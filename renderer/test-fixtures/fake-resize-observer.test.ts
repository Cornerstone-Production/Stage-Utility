// The shared ResizeObserver stand-in, held to what fake-resize-observer.ts says it does.

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { installDom } from "../test-dom.js";
import { stubSizes } from "./element-size.js";
import { FakeResizeObserver } from "./fake-resize-observer.js";

const teardown = installDom();
after(teardown);

const g = globalThis as unknown as { ResizeObserver?: unknown; window: { ResizeObserver?: unknown } };
const INERT = g.ResizeObserver;
const div = (): HTMLElement => document.createElement("div");
/** A test's `t`, that a test can end by hand. */
function ending(): { t: never; end: () => void } {
  const hooks: (() => void)[] = [];
  return { t: { after: (fn: () => void) => hooks.push(fn) } as never, end: () => hooks.forEach((fn) => fn()) };
}

describe("install", () => {
  test("is the page's ResizeObserver, global and window's, and installDom's comes back at the end", () => {
    const { t, end } = ending();
    const RO = FakeResizeObserver.install(t);
    assert.deepEqual([g.ResizeObserver === RO, g.window.ResizeObserver === RO], [true, true]);
    end();
    assert.deepEqual([g.ResizeObserver === INERT, g.window.ResizeObserver === INERT], [true, true]);
  });

  test("forgets the observers of an earlier test", () => {
    const first = ending();
    const RO = FakeResizeObserver.install(first.t);
    new RO(() => {});
    assert.equal(RO.instances.length, 1);
    new RO(() => {}).observe(div());
    first.end();
    const second = ending();
    FakeResizeObserver.install(second.t);
    assert.deepEqual([FakeResizeObserver.instances.length, FakeResizeObserver.observations.length], [0, 0]);
    second.end();
  });

  test("an install and a remove in one test, put back first in, first out as Node runs them, leave installDom's", () => {
    const { t, end } = ending();
    FakeResizeObserver.install(t);
    FakeResizeObserver.remove(t);
    assert.equal(g.ResizeObserver, undefined);
    end();
    assert.deepEqual([g.ResizeObserver === INERT, g.window.ResizeObserver === INERT], [true, true]);
  });

  test("remove takes the page's ResizeObserver away, and puts it back", () => {
    const { t, end } = ending();
    FakeResizeObserver.remove(t);
    assert.deepEqual([g.ResizeObserver, g.window.ResizeObserver, "ResizeObserver" in g], [undefined, undefined, false]);
    end();
    assert.equal(g.ResizeObserver, INERT);
  });
});

describe("what it does", () => {
  test("keeps what each observer watches, and the live ones are those watching something", (t) => {
    const RO = FakeResizeObserver.install(t);
    const [a, b] = [div(), div()];
    const one = new RO(() => {});
    const two = new RO(() => {});
    assert.equal(RO.live().length, 0);
    one.observe(a);
    one.observe(a);
    one.observe(b);
    two.observe(b);
    assert.deepEqual([one.observed.length, RO.live().length], [2, 2]);
    one.unobserve(a);
    assert.deepEqual([one.observed.length, RO.live().length], [1, 2]);
    assert.deepEqual(RO.observations, [a, a, b, b]);
    two.disconnect();
    assert.deepEqual([two.observed.length, RO.live().length, RO.instances.length], [0, 1, 2]);
  });

  test("reports a box to every live observer, an entry for each element it watches, and the observer second", (t) => {
    const RO = FakeResizeObserver.install(t);
    const seen: string[] = [];
    const [a, b] = [div(), div()];
    a.id = "a";
    b.id = "b";
    const one = new RO((entries, observer) => seen.push(`one ${entries.map((e) => `${e.target.id}:${e.contentRect.width}x${e.contentRect.height}`).join(",")} ${observer === (one as unknown)}`));
    const idle = new RO(() => seen.push("idle"));
    new RO(() => seen.push("never observed"));
    one.observe(a);
    one.observe(b);
    idle.observe(a);
    idle.disconnect();
    RO.fire({ width: 640, height: 360 });
    assert.deepEqual(seen, ["one a:640x360,b:640x360 true"]);
  });

  test("a box not given is what the element's own client size says now, and one observer can be told alone", (t) => {
    const RO = FakeResizeObserver.install(t);
    let wide = 300;
    stubSizes({ clientWidth: () => wide, clientHeight: 40 }, t);
    const seen: string[] = [];
    const one = new RO((entries) => seen.push(`${entries[0]!.contentRect.width}x${entries[0]!.contentRect.height}`));
    const other = new RO(() => seen.push("other"));
    one.observe(div());
    other.observe(div());
    one.fire();
    wide = 500;
    one.fire();
    one.fire({ width: 5, height: 6 });
    one.fire({ width: 7 });
    assert.deepEqual(seen, ["300x40", "500x40", "5x6", "7x40"]);
  });

  test("onObserve reports a box as soon as an element is observed, read again each time when it is a function, and install clears it", (t) => {
    const RO = FakeResizeObserver.install(t);
    const seen: string[] = [];
    let wide = 400;
    RO.onObserve = () => ({ width: wide, height: 10 });
    new RO((entries) => seen.push(`${entries.length}:${entries[0]!.contentRect.width}`)).observe(div());
    wide = 800;
    new RO((entries) => seen.push(`${entries.length}:${entries[0]!.contentRect.width}`)).observe(div());
    RO.onObserve = { width: 5 };
    new RO((entries) => seen.push(`${entries[0]!.contentRect.width}x${entries[0]!.contentRect.height}`)).observe(div());
    assert.deepEqual(seen, ["1:400", "1:800", "5x0"]);
    const next = ending();
    FakeResizeObserver.install(next.t);
    assert.equal(FakeResizeObserver.onObserve, undefined);
    next.end();
  });

  test("tells nothing before it is told, as a browser does until layout", (t) => {
    const RO = FakeResizeObserver.install(t);
    let calls = 0;
    new RO(() => calls++).observe(div());
    assert.equal(calls, 0);
  });
});
