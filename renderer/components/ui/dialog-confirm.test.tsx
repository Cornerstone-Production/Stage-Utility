// dialog-confirm.test.tsx — the shared Dialog closes on Confirm only once the confirm worked.
//
// handleConfirm called onConfirm without waiting and closed straight away, so a
// confirm that wrote to the server closed the dialog before it was answered, and a
// failed write lost what was typed (New view, Save as layout). A confirm that
// returns a promise now holds the dialog open, Confirm off, until it settles.
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { Dialog } = await import("./dialog.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

async function open(onConfirm: () => unknown) {
  render(
    React.createElement(
      Dialog,
      { trigger: React.createElement("button", { type: "button" }, "Open"), title: "Name it", confirmLabel: "Save", onConfirm: onConfirm as never },
      React.createElement("input", { "aria-label": "Name", defaultValue: "Typed" }),
    ),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
  });
  await settle();
}

const isOpen = () => screen.queryByRole("dialog") !== null;
const confirm = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  });
  await settle();
};

test("a confirm whose promise rejects keeps the dialog open with what was typed", async () => {
  await open(async () => {
    throw new Error("save failed, already told");
  });
  await confirm();
  assert.equal(isOpen(), true, "the dialog closed on a confirm that failed");
  assert.equal((screen.getByLabelText("Name") as HTMLInputElement).value, "Typed");
});

test("a confirm that resolves false keeps the dialog open; one that resolves closes it", async () => {
  await open(async () => false);
  await confirm();
  assert.equal(isOpen(), true, "a confirm that answered false closed the dialog");
  cleanup();
  await open(async () => undefined);
  await confirm();
  assert.equal(isOpen(), false, "a confirm that worked left the dialog open");
});

test("Confirm is off while its promise is out", async () => {
  let answer!: () => void;
  await open(() => new Promise<void>((r) => (answer = r)));
  await confirm();
  assert.equal((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled, true, "Confirm could be pressed again while the first was out");
  await act(async () => answer());
  await settle();
  assert.equal(isOpen(), false);
});

test("control: a plain confirm closes the dialog at once", async () => {
  await open(() => undefined);
  await confirm();
  assert.equal(isOpen(), false);
});
