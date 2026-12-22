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

test("a confirm whose promise rejects keeps the dialog open with what was typed, and the fault is logged", async () => {
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void warned.push(a.map(String).join(" "));
  try {
    await open(async () => {
      throw new Error("handler threw");
    });
    await confirm();
  } finally {
    console.warn = warn;
  }
  assert.equal(isOpen(), true, "the dialog closed on a confirm that failed");
  assert.equal((screen.getByLabelText("Name") as HTMLInputElement).value, "Typed");
  assert.ok(warned.some((l) => l.startsWith("[settings]") && l.includes("Name it") && l.includes("handler threw")), `the rejection was swallowed: ${JSON.stringify(warned)}`);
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

test("a confirm that rejects says why inside the dialog, stays open, and the next attempt clears it", async () => {
  const warn = console.warn;
  console.warn = () => {};
  let attempt = 0;
  try {
    await open(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("name already taken");
    });
    await confirm();
    assert.equal(isOpen(), true, "the dialog closed on a confirm that failed");
    const note = screen.getByRole("alert");
    assert.match(note.textContent ?? "", /name already taken/, "the operator was not told why");
    assert.equal((screen.getByLabelText("Name") as HTMLInputElement).value, "Typed");
    await confirm();
  } finally {
    console.warn = warn;
  }
  assert.equal(isOpen(), false, "the retry that worked left the dialog open");
});

test("the message is gone on the next attempt, before it settles", async () => {
  const warn = console.warn;
  console.warn = () => {};
  let attempt = 0;
  let answer!: () => void;
  try {
    await open(() => {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error("boom"));
      return new Promise<void>((r) => (answer = r));
    });
    await confirm();
    assert.equal(screen.queryByRole("alert") !== null, true);
    await confirm();
    assert.equal(screen.queryByRole("alert"), null, "the old message stayed up during the retry");
    await act(async () => answer());
    await settle();
  } finally {
    console.warn = warn;
  }
});
