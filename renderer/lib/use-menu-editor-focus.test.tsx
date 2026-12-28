// A menu item that shows an inline editor hands focus to it. jsdom reproduces Radix's
// focus return to the trigger (a tick after the menu closes), so the guard here is real:
// without the hook's onCloseAutoFocus the field is on screen and the trigger holds focus.

import { strict as assert } from "node:assert";
import { after, describe, test } from "node:test";

import { installDom } from "../test-dom.js";

const teardown = installDom();

const { render, cleanup, act, fireEvent, screen } = await import("@testing-library/react");
const { useState } = await import("react");
const { DropdownMenu } = await import("radix-ui");
const { settle } = await import("../test-dom.js");
const { useMenuEditorFocus } = await import("./use-menu-editor-focus.js");

after(() => {
  cleanup();
  teardown();
});

function Row({ onSave, showEditor = true }: { onSave: (name: string) => void; showEditor?: boolean }) {
  const [name, setName] = useState("Opening");
  const [editing, setEditing] = useState(false);
  const { field, opens, onCloseAutoFocus } = useMenuEditorFocus();
  return (
    <div>
      {editing ? (
        <input
          ref={field}
          aria-label="Name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              onSave(name);
              setEditing(false);
            } else if (e.key === "Escape") setEditing(false);
          }}
        />
      ) : (
        <span>{name}</span>
      )}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button type="button">Actions</button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content onCloseAutoFocus={onCloseAutoFocus}>
            <DropdownMenu.Item onSelect={opens(() => setEditing(showEditor))}>Rename</DropdownMenu.Item>
            <DropdownMenu.Item onSelect={() => {}}>Duplicate</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  );
}

async function openAndChoose(item: string) {
  const trigger = screen.getByRole("button", { name: "Actions" });
  await act(async () => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
    await settle();
  });
  const row = screen.getByRole("menuitem", { name: item });
  await act(async () => {
    fireEvent.pointerDown(row, { button: 0, ctrlKey: false });
    fireEvent.pointerUp(row, { button: 0, ctrlKey: false });
    fireEvent.click(row);
    await settle();
  });
  await settle();
  return trigger;
}

describe("useMenuEditorFocus", () => {
  test("the editor an item shows has the caret, so typing needs no click and Enter saves", async (t) => {
    t.after(() => cleanup());
    const saved: string[] = [];
    render(<Row onSave={(n) => saved.push(n)} />);
    await openAndChoose("Rename");
    const field = screen.getByLabelText("Name");
    assert.ok(document.activeElement === field, "focus is on the editor, not back on the menu's trigger");
    const typedInto = document.activeElement as HTMLInputElement;
    assert.equal(typedInto.selectionStart, 0);
    assert.equal(typedInto.selectionEnd, "Opening".length, "the old name is selected, so typing replaces it");
    await act(async () => {
      fireEvent.change(typedInto, { target: { value: "Welcome" } });
      fireEvent.keyDown(typedInto, { key: "Enter" });
    });
    assert.deepEqual(saved, ["Welcome"]);
    await settle();
    assert.ok(document.activeElement === screen.getByRole("button", { name: "Actions" }), "with the editor gone, focus is back on the menu's trigger, not on the page");
  });

  test("Escape closes the editor and focus goes back to the trigger", async (t) => {
    t.after(() => cleanup());
    render(<Row onSave={() => {}} />);
    await openAndChoose("Rename");
    await act(async () => {
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    });
    await settle();
    assert.ok(document.activeElement === screen.getByRole("button", { name: "Actions" }), "focus is back on the menu's trigger");
  });

  test("an item that shows no editor still returns focus to the trigger", async (t) => {
    t.after(() => cleanup());
    render(<Row onSave={() => {}} />);
    const trigger = await openAndChoose("Duplicate");
    assert.ok(document.activeElement === trigger, "focus is back on the trigger");
  });

  test("an editor that did not appear leaves focus on the trigger, not on nothing", async (t) => {
    t.after(() => cleanup());
    render(<Row onSave={() => {}} showEditor={false} />);
    const trigger = await openAndChoose("Rename");
    assert.ok(document.activeElement === trigger, "focus is back on the trigger");
  });
});
