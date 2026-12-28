// The auto-close rules, on a mocked clock: what holds a panel open and what does not.
//
// NOT unit-tested here: whether a browser sends a pointermove when the page moves under a
// still pointer. The rule that survives it (same coordinates are not a move) is below.
//
// No assert is handed a page element: a failing one takes gigabytes to print.

import assert from "node:assert/strict";
import { after, afterEach, describe, test, type TestContext } from "node:test";

import { installDom } from "../test-dom.js";

const teardown = installDom();

const { act, cleanup, fireEvent, render } = await import("@testing-library/react");
const { useAutoClose } = await import("./use-auto-close.js");

afterEach(cleanup);
after(() => teardown());

function Panel({ seconds, onClose }: { seconds: number | null; onClose: () => void }) {
  const { ref, secondsLeft, held } = useAutoClose({ seconds, onClose });
  return (
    <section ref={ref} data-testid="panel">
      <span data-testid="left">{secondsLeft}</span>
      <span data-testid="held">{String(held)}</span>
      <button data-testid="inside">inside</button>
    </section>
  );
}

function setup(t: TestContext, seconds: number | null = 10) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let closed = 0;
  const r = render(<Panel seconds={seconds} onClose={() => { closed += 1; }} />);
  const panel = r.getByTestId("panel");
  return {
    ...r,
    closed: () => closed,
    panel,
    tick: (ms: number) => act(() => t.mock.timers.tick(ms)),
    move: (x: number, y: number) => act(() => { fireEvent.pointerMove(panel, { clientX: x, clientY: y }); }),
    text: (id: string) => r.getByTestId(id).textContent,
  };
}

describe("useAutoClose", () => {
  test("closes after its seconds", (t) => {
    const h = setup(t);
    h.tick(9750);
    assert.equal(h.closed(), 0);
    assert.equal(h.text("left"), "1");
    h.tick(250);
    assert.equal(h.closed(), 1);
  });

  test("null never closes", (t) => {
    const h = setup(t, null);
    h.tick(10 * 60 * 1000);
    assert.equal(h.closed(), 0);
  });

  test("focus inside holds it, and leaving resumes from the time left", (t) => {
    const h = setup(t);
    h.tick(4000);
    act(() => (h.getByTestId("inside") as HTMLButtonElement).focus());
    h.tick(30000);
    assert.equal(h.closed(), 0);
    assert.equal(h.text("held"), "true");
    assert.equal(h.text("left"), "6", "a hold must keep the time left");
    act(() => (document.activeElement as HTMLElement).blur());
    h.tick(5750);
    assert.equal(h.closed(), 0);
    h.tick(250);
    assert.equal(h.closed(), 1);
  });

  test("a pointer that has moved on it holds it until it leaves", (t) => {
    const h = setup(t);
    h.move(10, 10);
    h.move(12, 10);
    h.tick(30000);
    assert.equal(h.closed(), 0);
    assert.equal(h.text("held"), "true");
    act(() => { fireEvent.pointerLeave(h.panel); });
    h.tick(10000);
    assert.equal(h.closed(), 1);
  });

  test("a pointer that is already there and has not moved does not hold it", (t) => {
    // What a browser sends when the panel opens under a resting pointer.
    const h = setup(t);
    act(() => {
      fireEvent.pointerOver(h.panel, { clientX: 10, clientY: 10 });
      fireEvent.pointerEnter(h.panel, { clientX: 10, clientY: 10 });
    });
    h.move(10, 10);
    h.tick(10000);
    assert.equal(h.closed(), 1);
  });

  test("a position from before the pointer left is not compared with", (t) => {
    const h = setup(t);
    h.move(10, 10);
    act(() => { fireEvent.pointerLeave(h.panel); });
    h.move(90, 40);
    h.tick(10000);
    assert.equal(h.closed(), 1);
  });

  test("a tap inside holds it after the finger lifts, until a tap outside", (t) => {
    const h = setup(t);
    act(() => {
      fireEvent.pointerDown(h.panel, { pointerType: "touch" });
      fireEvent.pointerLeave(h.panel, { pointerType: "touch" });
    });
    h.tick(30000);
    assert.equal(h.closed(), 0);
    act(() => { fireEvent.pointerDown(document.body, { pointerType: "touch" }); });
    h.tick(10000);
    assert.equal(h.closed(), 1);
  });

  test("a pointermove with unchanged coordinates does not hold it", (t) => {
    // A browser sends one when the page moves under a still pointer.
    const h = setup(t);
    h.move(10, 10);
    h.move(10, 10);
    h.move(10, 10);
    h.tick(10000);
    assert.equal(h.closed(), 1);
  });

  test("a press inside counts as moving on it", (t) => {
    const h = setup(t);
    act(() => { fireEvent.pointerDown(h.panel, { clientX: 5, clientY: 5 }); });
    h.tick(30000);
    assert.equal(h.closed(), 0);
  });

  test("unmounting clears the timer", (t) => {
    const h = setup(t);
    h.unmount();
    h.tick(30000);
    assert.equal(h.closed(), 0);
  });
});
