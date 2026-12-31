// fake-resize-observer.ts — the ResizeObserver a renderer test starts from when the
// code under test measures itself and the test needs to know that it asked, or to tell
// it the box changed. It has the real interface (observe, unobserve, disconnect) and
// keeps what was done to it, so a test reads what it needs and the base never filters.
//
//   const RO = FakeResizeObserver.install(t);
//   render(<Panel />);
//   assert.equal(RO.live().length, 1);
//   RO.fire({ width: 640, height: 360 });
//
// What it keeps, across every observer a test's code makes (empty at each `install`):
//   RO.instances   every observer constructed, oldest first
//   RO.observations  every element handed to observe(), in order, one that is observed
//                  again included
//   RO.live()      those observing something now: observed at least once, and not
//                  disconnected since, or unobserved down to nothing
//   observer.observed   the elements that observer watches now, in the order given
//
// It reports nothing until told: layout is what makes the real one speak, and jsdom has
// none. The one thing a browser does without being told is answer once as soon as an
// element is observed, and `RO.onObserve = { width: 640 }` (or a function returning a
// box, read each time) makes this one do that for every observe(); unset, it does not. `fire(box)` reports to every live observer, one entry for
// each element it watches, with `contentRect` the box given, or when none is given what
// that element's clientWidth and clientHeight say now (a test that stubs them with
// stubSizes has stubbed what the observer reports), and the callback gets the observer as
// its second argument. A disconnected observer hears
// nothing. `observer.fire(box)` reports to one.
//
// A test that is about a browser with no ResizeObserver at all (a panel's fallback
// engine) calls `FakeResizeObserver.remove(t)`.
//
// installDom (test-dom.ts) gives every test a ResizeObserver that does nothing, which
// is enough for a page that measures but whose test does not care. A test that does is
// this one.
//
// TEST-ONLY: no `.test.` in the filename on purpose; see fake-event-source.ts.

import * as runner from "node:test";
import type { TestContext } from "node:test";

/** What an entry's `contentRect` carries, in the numbers a test cares about. */
export interface ObservedBox {
  width?: number;
  height?: number;
}

type Callback = (entries: ResizeObserverEntry[], observer: ResizeObserver) => void;

const KEY = "ResizeObserver";

export class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  static observations: Element[] = [];
  /** A box to report at once for each element observed, or a function that gives it; none by default. */
  static onObserve: ObservedBox | (() => ObservedBox) | undefined;

  /** The observers watching something now. */
  static live(): FakeResizeObserver[] {
    return FakeResizeObserver.instances.filter((o) => o.observed.length > 0);
  }

  /** Report a box to every live observer. */
  static fire(box?: ObservedBox): void {
    for (const o of FakeResizeObserver.live()) o.fire(box);
  }

  /** Make this the page's ResizeObserver until the test ends (`t`), or the file does, forgetting every earlier observer. */
  static install(t?: TestContext): typeof FakeResizeObserver {
    return swap(t, FakeResizeObserver);
  }

  /** Take the page's ResizeObserver away, as a browser without one has it, until the test ends. */
  static remove(t?: TestContext): void {
    swap(t, undefined);
  }

  /** The elements this observer watches now. */
  observed: Element[] = [];
  private readonly callback: Callback;

  constructor(callback: Callback) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }

  observe(el: Element): void {
    FakeResizeObserver.observations.push(el);
    if (!this.observed.includes(el)) this.observed.push(el);
    const { onObserve } = FakeResizeObserver;
    if (onObserve) this.fire(typeof onObserve === "function" ? onObserve() : onObserve);
  }

  unobserve(el: Element): void {
    this.observed = this.observed.filter((o) => o !== el);
  }

  disconnect(): void {
    this.observed = [];
  }

  /** Report a box for each element watched. Nothing, once disconnected. */
  fire(box?: ObservedBox): void {
    if (this.observed.length === 0) return;
    const entries = this.observed.map((target) => {
      const { width = target.clientWidth, height = target.clientHeight } = box ?? {};
      return { target, contentRect: { width, height, x: 0, y: 0, top: 0, left: 0, right: width, bottom: height } } as unknown as ResizeObserverEntry;
    });
    this.callback(entries, this as unknown as ResizeObserver);
  }
}

/** Where a page reads its ResizeObserver from: the global, and the window's own, which are
 *  two names for it in a DOM test and one in a browser. */
function holders(): Record<string, unknown>[] {
  const g = globalThis as unknown as Record<string, unknown>;
  const w = g.window as Record<string, unknown> | undefined;
  return w && w !== g ? [g, w] : [g];
}

function swap(t: TestContext | undefined, now: typeof FakeResizeObserver | undefined): typeof FakeResizeObserver {
  if (!t && runner.getTestContext?.()) throw new Error("FakeResizeObserver was called with no context inside a test or a hook: hand it `t`, or call it at the top of the file");
  const was = holders().map((h) => [h, Object.getOwnPropertyDescriptor(h, KEY)] as const);
  FakeResizeObserver.instances = [];
  FakeResizeObserver.observations = [];
  FakeResizeObserver.onObserve = undefined;
  for (const h of holders()) {
    if (now) Object.defineProperty(h, KEY, { value: now, configurable: true, writable: true });
    else delete h[KEY];
  }
  const restore = (): void => {
    for (const [h, d] of was) {
      if (d) Object.defineProperty(h, KEY, d);
      else delete h[KEY];
    }
  };
  if (t) t.after(restore);
  else runner.after(restore);
  return FakeResizeObserver;
}
