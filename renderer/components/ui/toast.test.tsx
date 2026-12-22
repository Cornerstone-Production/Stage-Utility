// A toast that carries a button must not leave while the pointer is on it.
//
// The countdown is Radix's, which stops while the pointer is over the toasts or
// focus is in them. The store used to run a timer of its own beside it, and that
// one took an Undo out from under the pointer after four seconds whatever Radix
// was doing. Time is mocked (setTimeout and Date: Radix works the remaining time
// out from the clock), so nothing here waits.
//
// NOT covered here, driven in a browser instead: that a real pointer resting on
// the toast is what reaches Radix as these dispatched events.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, mock, test } from "node:test";

import { installRenderDom, unmountAndTeardown } from "../../test-dom.js";

const teardown = installRenderDom();

const { render, cleanup, act, fireEvent } = await import("@testing-library/react");
const React = (await import("react")).default;
const { Toaster, toast, __resetToastsForTests } = await import("./toast.js");

afterEach(() => {
  mock.timers.reset();
  cleanup();
});
after(() => unmountAndTeardown(cleanup, teardown));

const present = (text: string) => document.body.textContent?.includes(text) ?? false;
/** Radix watches the wrapper around the list, so a pointer leaving is dispatched there. */
const viewport = () => document.querySelector("ol")!;

function showToast(message: string, withAction: boolean) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  render(React.createElement(Toaster));
  act(() => {
    if (withAction) toast.info(message, { action: { label: "Undo", onSelect: () => {} } });
    else toast.info(message);
  });
  assert.ok(present(message), "the toast never appeared");
}
const advance = (ms: number) => act(() => { mock.timers.tick(ms); });

describe("a toast with a button", () => {
  test("a plain toast goes after about 4 seconds", () => {
    showToast("Plain one", false);
    advance(3_500);
    assert.ok(present("Plain one"), "a plain toast left early");
    advance(1_000);
    assert.equal(present("Plain one"), false, "a plain toast never left");
  });

  test("is shown for 8 seconds, longer than one without", () => {
    showToast("Has a button", true);
    advance(7_000);
    assert.ok(present("Has a button"), "a toast with a button left before 8 s");
    advance(1_500);
    assert.equal(present("Has a button"), false, "a toast with a button never left");
  });

  test("stays while the pointer is on it, however long, and then runs out", () => {
    showToast("Hold me", true);
    advance(3_000);
    act(() => { fireEvent.pointerMove(viewport()); });
    advance(60_000);
    assert.ok(present("Hold me"), "the toast left from under the pointer");
    act(() => { fireEvent.pointerLeave(viewport().parentElement!); });
    advance(4_000);
    assert.ok(present("Hold me"), "the countdown did not resume with the time it had left (about 5 s)");
    advance(2_000);
    assert.equal(present("Hold me"), false, "the toast never left after the pointer did");
  });

  test("stays while focus is in it", () => {
    showToast("Focus me", true);
    advance(3_000);
    act(() => { fireEvent.focusIn(viewport()); });
    advance(60_000);
    assert.ok(present("Focus me"), "the toast left while focus was in it");
  });
});

describe("the same message again", () => {
  const count = (text: string) => (document.body.textContent?.split(text).length ?? 1) - 1;

  test("refreshes the toast instead of stacking another", () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    render(React.createElement(Toaster));
    act(() => {
      toast.success("Branding updated.");
      toast.success("Branding updated.");
      toast.success("Branding updated.");
    });
    assert.equal(count("Branding updated."), 1, "three identical toasts were stacked");
  });

  test("the refreshed toast is the newest, so it is the last one in the list", () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    render(React.createElement(Toaster));
    act(() => {
      toast.success("First");
      toast.success("Second");
      toast.success("First");
    });
    // The store is module-wide, so earlier tests' toasts may still be ahead of these two.
    const order = [...document.querySelectorAll(".text-footnote")].map((e) => e.textContent).slice(-2);
    assert.deepEqual(order, ["Second", "First"]);
  });

  test("restarts its countdown", () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    render(React.createElement(Toaster));
    act(() => toast.success("Branding updated."));
    advance(3_000);
    act(() => toast.success("Branding updated."));
    advance(3_000); // 6 s after the first, 3 s after the second
    assert.ok(present("Branding updated."), "the refreshed toast kept the first one's clock");
    advance(1_500);
    assert.equal(present("Branding updated."), false, "the refreshed toast never left");
  });

  test("a different message, a different type, or a toast with a button is its own toast", () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    render(React.createElement(Toaster));
    act(() => {
      toast.success("Saved");
      toast.error("Saved");
      toast.success("Saved too");
      toast.info("Saved");
      toast.info("Saved", { action: { label: "Undo", onSelect: () => {} } });
      toast.info("Saved", { action: { label: "Undo", onSelect: () => {} } });
    });
    assert.equal(count("Saved"), 6, "toasts that are not the same were merged");
  });

  test("a plain toast arriving after one that carries a button does not take the button away", () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    render(React.createElement(Toaster));
    act(() => {
      toast.info("Deleted it", { action: { label: "Undo it", onSelect: () => {} } });
      toast.info("Deleted it");
    });
    assert.equal(count("Deleted it"), 2, "the toast with the Undo button was merged away");
    assert.ok(present("Undo it"), "the Undo button is gone");
  });
});

describe("the Toaster", () => {
  test("shows a toast fired before it mounted", () => {
    // It started empty and heard only of later toasts, so a boot-time failure
    // was silent until the next toast brought every held one up at once.
    toast.error("Fired before mount");
    render(React.createElement(Toaster));
    assert.ok(present("Fired before mount"), "a toast fired before the Toaster mounted was not shown");
  });

  test("shows at most eight held toasts on mount, however many fired before it", () => {
    // A boot loop failing once per retry before the Toaster mounts: the same
    // message replaces itself, and distinct ones are capped.
    for (let i = 0; i < 20; i++) toast.error("Retrying the same thing");
    for (let i = 0; i < 20; i++) toast.error(`Distinct failure ${i}`);
    render(React.createElement(Toaster));
    assert.equal(document.querySelectorAll("li").length, 8, "every held toast came up at once");
    assert.ok(present("Distinct failure 19") && !present("Distinct failure 11"), "the cap kept the oldest, not the newest");
  });

  test("names its close button", () => {
    render(React.createElement(Toaster));
    act(() => toast.info("Named close"));
    const close = [...document.querySelectorAll("li button")].map((b) => b.getAttribute("aria-label"));
    assert.ok(close.includes("Dismiss"), `close buttons are named ${JSON.stringify(close)}`);
  });
});

// A sticky toast is for what must not be missed (what a restore left out): it
// stays until dismissed, by its X or by keyboard (F8 reaches the toasts, then
// Escape), and a screen reader hears it once.
//
// NOT covered here, driven in a browser instead: that it survives the server's
// restart after a restore (Settings does not reload, which needs a real server
// to go away and come back), and that the F8 key itself moves focus to the
// list (Radix's hotkey; here the list is focused directly).
describe("a sticky toast", () => {
  beforeEach(() => {
    __resetToastsForTests();
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    render(React.createElement(Toaster));
  });
  afterEach(() => act(() => __resetToastsForTests()));

  const toastLi = (text: string) => [...document.querySelectorAll("li")].find((li) => li.textContent?.includes(text));
  /** Radix's live region: one per toast as it mounts, gone a second later. */
  const announcers = () => document.querySelectorAll('[role="status"]').length;

  test("stays past every countdown, while a plain one beside it still goes", () => {
    act(() => {
      toast.error("Left out 7 views", { sticky: true });
      toast.error("Plain failure");
    });
    advance(60_000);
    assert.ok(present("Left out 7 views"), "the sticky toast ran out");
    assert.equal(present("Plain failure"), false, "a plain toast stopped running out");
  });

  test("its X, which is named, dismisses it", () => {
    act(() => toast.error("Left out 7 views", { sticky: true }));
    const close = toastLi("Left out 7 views")!.querySelector('button[aria-label="Dismiss"]');
    assert.ok(close, "the sticky toast has no named close button");
    fireEvent.click(close);
    advance(1_000);
    assert.equal(present("Left out 7 views"), false, "the X did not dismiss it");
  });

  test("Escape with focus in it dismisses it", () => {
    act(() => toast.error("Left out 7 views", { sticky: true }));
    const li = toastLi("Left out 7 views")!;
    act(() => li.focus());
    fireEvent.keyDown(li, { key: "Escape" });
    advance(1_000);
    assert.equal(present("Left out 7 views"), false, "Escape on the focused toast did not dismiss it");
  });

  test("Escape on the list F8 focuses dismisses it", () => {
    act(() => toast.error("Left out 7 views", { sticky: true }));
    act(() => viewport().focus());
    fireEvent.keyDown(viewport(), { key: "Escape" });
    advance(1_000);
    assert.equal(present("Left out 7 views"), false, "F8 then Escape did not dismiss it");
  });

  test("an Escape pressed elsewhere leaves it up, and still reaches the page", () => {
    act(() => toast.error("Left out 7 views", { sticky: true }));
    let heard = false;
    const pageHandler = (e: KeyboardEvent) => { heard = e.key === "Escape" && !e.defaultPrevented; };
    window.addEventListener("keydown", pageHandler);
    try {
      fireEvent.keyDown(document.body, { key: "Escape" });
    } finally {
      window.removeEventListener("keydown", pageHandler);
    }
    advance(1_000);
    assert.ok(present("Left out 7 views"), "an Escape meant for something else closed the sticky toast");
    assert.ok(heard, "the sticky toast took the Escape from the page's own handlers");
    // The Escape it ignored leaves nothing behind: its X still closes it.
    fireEvent.click(toastLi("Left out 7 views")!.querySelector('button[aria-label="Dismiss"]')!);
    advance(1_000);
    assert.equal(present("Left out 7 views"), false, "after a stray Escape, the X no longer closes it");
  });

  test("the same message again keeps the toast shown, so it is announced once", () => {
    act(() => toast.error("Left out 7 views", { sticky: true }));
    const li = toastLi("Left out 7 views");
    assert.equal(announcers(), 1, "the toast was not put in a live region");
    advance(1_500);
    assert.equal(announcers(), 0, "the live region outlived its announcement");
    act(() => toast.error("Left out 7 views", { sticky: true }));
    // Compared to a boolean: a failing assert holding two DOM nodes hangs the reporter.
    assert.ok(toastLi("Left out 7 views") === li, "the toast was remounted, which announces it again");
    assert.equal(announcers(), 0, "the same message was announced again");
    // A re-render (another toast arriving) announces only the new one.
    act(() => toast.success("Restored."));
    assert.equal(announcers(), 1, "a re-render announced the sticky toast again");
  });

  test("is never dropped to make room for later toasts", () => {
    act(() => {
      toast.error("Left out 7 views", { sticky: true });
      for (let i = 0; i < 20; i++) toast.error(`Distinct failure ${i}`);
    });
    assert.ok(present("Left out 7 views"), "a burst of later toasts dropped the sticky one unread");
    assert.equal(document.querySelectorAll("li").length, 8, "the store held more than eight");
  });
});
