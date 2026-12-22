// dialog-enter.test.tsx — Enter in a single-line field of the shared Dialog confirms, like its Confirm button.
//
// Rename view (Screens) had one Input and no way to submit it from the keyboard: Enter did nothing until Rename was
// clicked. Fixed once in Dialog, which all four <Dialog onConfirm> callers share. Enter must NOT confirm from a
// textarea (newline), from a button (Cancel, which Enter already clicks), mid-IME-composition, or while the
// dialog says it cannot confirm (confirmDisabled, or a confirm still in flight).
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

async function open(props: { onConfirm: () => unknown; confirmDisabled?: boolean }) {
  render(
    React.createElement(
      Dialog,
      { trigger: React.createElement("button", { type: "button" }, "Open"), title: "Name it", confirmLabel: "Save", ...props } as never,
      React.createElement("input", { "aria-label": "Name", defaultValue: "Typed" }),
      React.createElement("textarea", { "aria-label": "Notes" }),
      React.createElement("input", { "aria-label": "Tick", type: "checkbox" }),
    ),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
  });
  await settle();
}

const isOpen = () => screen.queryByRole("dialog") !== null;
/** fireEvent returns false when a handler called preventDefault. */
async function enter(target: HTMLElement, init: Record<string, unknown> = {}): Promise<boolean> {
  let notPrevented = true;
  await act(async () => {
    notPrevented = fireEvent.keyDown(target, { key: "Enter", ...init });
  });
  await settle();
  return notPrevented;
}

test("Enter in a text input runs onConfirm once and closes the dialog", async () => {
  let calls = 0;
  await open({ onConfirm: () => void calls++ });
  await enter(screen.getByLabelText("Name"));
  assert.equal(calls, 1, "Enter did not confirm");
  assert.equal(isOpen(), false);
});

test("Enter does nothing while confirmDisabled", async () => {
  let calls = 0;
  await open({ onConfirm: () => void calls++, confirmDisabled: true });
  await enter(screen.getByLabelText("Name"));
  assert.equal(calls, 0, "Enter confirmed a dialog whose Confirm is disabled");
  assert.equal(isOpen(), true);
});

test("Enter in a textarea is left alone: no confirm, default (newline) not prevented", async () => {
  let calls = 0;
  await open({ onConfirm: () => void calls++ });
  const notPrevented = await enter(screen.getByLabelText("Notes"));
  assert.equal(calls, 0);
  assert.equal(notPrevented, true, "Enter in a textarea was preventDefault-ed, so no newline");
  assert.equal(isOpen(), true);
});

test("Enter on Cancel, or on a checkbox, does not confirm", async () => {
  let calls = 0;
  await open({ onConfirm: () => void calls++ });
  await enter(screen.getByRole("button", { name: "Cancel" }));
  await enter(screen.getByLabelText("Tick"));
  assert.equal(calls, 0);
});

test("the Enter that commits an IME composition does not confirm", async () => {
  let calls = 0;
  await open({ onConfirm: () => void calls++ });
  await enter(screen.getByLabelText("Name"), { isComposing: true });
  await enter(screen.getByLabelText("Name"), { keyCode: 229 });
  assert.equal(calls, 0);
  assert.equal(isOpen(), true);
});

test("a second Enter while the confirm is in flight does not run it again", async () => {
  let calls = 0;
  let release: (v: boolean) => void = () => {};
  await open({ onConfirm: () => (calls++, new Promise<boolean>((r) => (release = r))) });
  await enter(screen.getByLabelText("Name"));
  await enter(screen.getByLabelText("Name"));
  assert.equal(calls, 1, "a double Enter ran the confirm twice");
  await act(async () => release(true));
  await settle();
  assert.equal(isOpen(), false);
});
