// element-size.ts — the one place a renderer test gives elements a size.
//
// jsdom does no layout: every box is 0x0, and a component that measures itself
// (getBoundingClientRect, clientWidth, offsetHeight, scrollWidth) gets nothing to
// work with. A test that needs a size says which properties it answers, and what each
// answers: a number, or a function of the element that is asked, which is how one
// answer differs by element and how an answer changes during a test (the function
// reads a `let` the test moves).
//
//   stubSizes({ rect: { width: 1000, height: 600 } }, t);
//   const sizes = stubSizes({ clientWidth: 100, scrollWidth: (el) => Number(el.dataset.fit) * 10 });
//   boxOf(svg, { rect: { width: 500, height: 300 } });
//   const rows = withSizes({ clientHeight: 253 }, () => draw());   // a helper with no `t`
//
// Only the properties named are answered; the rest stay jsdom's, so a test that
// guards WHICH property the code reads can give the others nothing at all. Every
// answer given is recorded in `reads`, in order, by property name, so a test can
// count how often the DOM was asked. `rect` is the whole DOMRect of the numbers
// given (left and top default to 0).
//
// Each property goes where jsdom keeps it (Element.prototype, or HTMLElement.prototype
// for offsetWidth and offsetHeight), so an answer is for every element, as a layout's is.
// `stubSizes` puts the original back when the test ends, even one that failed: hand it
// the test's `t`, or call it with none at the top of a file, and it goes at the end of
// the file. `restore()` does it sooner, and twice is harmless. `boxOf` is for one element
// the test made: nothing is left to put back when the element is gone.
//
// A browser answers these with layout. A test that needs one to change after the page
// is up (a resize) moves what its function reads and fires the observer, with
// FakeResizeObserver (fake-resize-observer.ts).
//
// TEST-ONLY: no `.test.` in the filename on purpose; see fake-event-source.ts.

import * as runner from "node:test";
import type { TestContext } from "node:test";

type Answer = number | ((el: Element) => number);

/** What a box answers, in the numbers a test cares about. */
export interface Rect {
  width?: number;
  height?: number;
  left?: number;
  top?: number;
}

export interface Sizes {
  clientWidth?: Answer;
  clientHeight?: Answer;
  offsetWidth?: Answer;
  offsetHeight?: Answer;
  scrollWidth?: Answer;
  scrollHeight?: Answer;
  /** What getBoundingClientRect returns. */
  rect?: Rect | ((el: Element) => Rect);
}

export interface SizeStub {
  /** Every property answered, in order, by the name the code read it under. */
  reads: string[];
  /** Put the original back now. */
  restore: () => void;
}

const NUMBERS = ["clientWidth", "clientHeight", "offsetWidth", "offsetHeight", "scrollWidth", "scrollHeight"] as const;

function domRect({ width = 0, height = 0, left = 0, top = 0 }: Rect): DOMRect {
  return { width, height, left, top, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({ width, height, left, top }) } as DOMRect;
}

/** The prototype where jsdom keeps `name`, found from `Element.prototype` down. */
function owner(name: string): object {
  const { Element, HTMLElement } = globalThis as unknown as { Element: { prototype: object }; HTMLElement: { prototype: object } };
  for (const proto of [Element.prototype, HTMLElement.prototype]) if (Object.getOwnPropertyDescriptor(proto, name)) return proto;
  throw new Error(`no element in this DOM has ${name}: is there a DOM yet? (installDom, installRenderDom)`);
}

function define(sizes: Sizes, on?: object): SizeStub {
  const reads: string[] = [];
  const put: { target: object; name: string; was: PropertyDescriptor | undefined }[] = [];
  const set = (name: string, descriptor: PropertyDescriptor): void => {
    const target = on ?? owner(name);
    put.push({ target, name, was: Object.getOwnPropertyDescriptor(target, name) });
    Object.defineProperty(target, name, { configurable: true, ...descriptor });
  };
  for (const name of NUMBERS) {
    const answer = sizes[name];
    if (answer === undefined) continue;
    set(name, {
      get(this: Element) {
        reads.push(name);
        return typeof answer === "function" ? answer(this) : answer;
      },
    });
  }
  const { rect } = sizes;
  if (rect !== undefined) {
    set("getBoundingClientRect", {
      writable: true,
      value(this: Element) {
        reads.push("getBoundingClientRect");
        return domRect(typeof rect === "function" ? rect(this) : rect);
      },
    });
  }
  let done = false;
  return {
    reads,
    restore() {
      if (done) return;
      done = true;
      for (const { target, name, was } of put.reverse()) {
        if (was) Object.defineProperty(target, name, was);
        else delete (target as Record<string, unknown>)[name];
      }
    },
  };
}

/** Answer these sizes for every element until the test ends (`t`), or the file does. */
export function stubSizes(sizes: Sizes, t?: TestContext): SizeStub {
  if (!t && runner.getTestContext?.()) throw new Error("stubSizes was called with no context inside a test or a hook: hand it `t`, or call it at the top of the file");
  const stub = define(sizes);
  if (t) t.after(stub.restore);
  else runner.after(stub.restore);
  return stub;
}

/** Answer these sizes for every element while `run` runs, a promise's too, and put the original
 *  back when it returns or throws: for a helper a test calls with no `t` of its own. */
export function withSizes<T>(sizes: Sizes, run: () => T): T {
  const stub = define(sizes);
  let result: T;
  try {
    result = run();
  } catch (e) {
    stub.restore();
    throw e;
  }
  if (!(result instanceof Promise)) {
    stub.restore();
    return result;
  }
  return result.finally(stub.restore) as T;
}

/** Answer these sizes for one element, the way its layout would. */
export function boxOf(el: Element, sizes: Sizes): void {
  define(sizes, el);
}
