// The shared element-size stand-in, held to what element-size.ts says it does: only the
// properties named are answered, an answer may depend on the element and change, every
// answer is recorded, and the original is put back, once, however the test ends.

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { installDom } from "../test-dom.js";
import { boxOf, stubSizes, withSizes } from "./element-size.js";

const teardown = installDom();
after(teardown);

const div = (): HTMLElement => document.createElement("div");
const own = (proto: object, name: string): boolean => Object.getOwnPropertyDescriptor(proto, name) !== undefined;

describe("what is answered", () => {
  test("a number answers for every element, and what is not named stays jsdom's zero", (t) => {
    stubSizes({ clientWidth: 400, offsetHeight: 30 }, t);
    const el = div();
    assert.deepEqual([el.clientWidth, el.offsetHeight, el.clientHeight, el.offsetWidth, el.scrollWidth, el.scrollHeight], [400, 30, 0, 0, 0, 0]);
    assert.equal(document.createElementNS("http://www.w3.org/2000/svg", "svg").clientWidth, 400);
  });

  test("a function answers for the element asked, and follows what it reads", (t) => {
    let wide = 100;
    stubSizes({ scrollWidth: (el) => (el.id === "a" ? wide : 1) }, t);
    const a = div();
    a.id = "a";
    const b = div();
    assert.deepEqual([a.scrollWidth, b.scrollWidth], [100, 1]);
    wide = 250;
    assert.equal(a.scrollWidth, 250);
  });

  test("rect is a whole DOMRect of the numbers given, left and top defaulting to 0", (t) => {
    stubSizes({ rect: { left: 10, width: 200, height: 50 } }, t);
    const r = div().getBoundingClientRect();
    assert.deepEqual([r.left, r.top, r.right, r.bottom, r.width, r.height, r.x, r.y], [10, 0, 210, 50, 200, 50, 10, 0]);
    assert.deepEqual(r.toJSON(), { left: 10, top: 0, width: 200, height: 50 });
  });

  test("a rect may depend on the element", (t) => {
    stubSizes({ rect: (el) => (el.id === "photo" ? { width: 300, height: 200 } : {}) }, t);
    const photo = div();
    photo.id = "photo";
    assert.deepEqual([photo.getBoundingClientRect().width, div().getBoundingClientRect().width], [300, 0]);
  });

  test("every answer is recorded by the name it was read under, in order", (t) => {
    const stub = stubSizes({ offsetHeight: 5, rect: { width: 1 } }, t);
    const el = div();
    void el.offsetHeight;
    el.getBoundingClientRect();
    void el.offsetHeight;
    void el.clientHeight;
    assert.deepEqual(stub.reads, ["offsetHeight", "getBoundingClientRect", "offsetHeight"]);
  });

  test("boxOf answers for the one element, and no other", () => {
    const a = div();
    const b = div();
    boxOf(a, { rect: { width: 500, height: 300 }, clientHeight: 7 });
    assert.deepEqual([a.getBoundingClientRect().width, a.clientHeight, b.getBoundingClientRect().width, b.clientHeight], [500, 7, 0, 0]);
  });
});

describe("what is put back", () => {
  const props = ["clientWidth", "offsetWidth", "scrollHeight", "getBoundingClientRect"];
  const where = (name: string): object => (own(Element.prototype, name) ? Element.prototype : HTMLElement.prototype);

  test("each property returns to the descriptor jsdom had, on the prototype jsdom keeps it on, and none is added elsewhere", () => {
    const before = props.map((n) => Object.getOwnPropertyDescriptor(where(n), n));
    const stub = stubSizes({ clientWidth: 1, offsetWidth: 2, scrollHeight: 3, rect: { width: 4 } }, { after() {} } as never);
    assert.deepEqual([own(HTMLElement.prototype, "clientWidth"), own(HTMLElement.prototype, "getBoundingClientRect")], [false, false]);
    assert.equal(div().offsetWidth, 2);
    stub.restore();
    props.forEach((n, i) => assert.deepEqual(Object.getOwnPropertyDescriptor(where(n), n), before[i], n));
    assert.equal(div().offsetWidth, 0);
  });

  test("it is handed to the test to run when the test ends, and running it twice does no harm", () => {
    const ends: (() => void)[] = [];
    const stub = stubSizes({ clientWidth: 9 }, { after: (fn: () => void) => ends.push(fn) } as never);
    assert.equal(ends.length, 1);
    assert.equal(div().clientWidth, 9);
    ends[0]();
    stub.restore();
    assert.equal(div().clientWidth, 0);
  });

  test("two stubs of one property end as the original, whichever is put back first, and each shows the later one meanwhile", () => {
    const hand = { after() {} } as never;
    const first = stubSizes({ clientWidth: 1 }, hand);
    const second = stubSizes({ clientWidth: 2 }, hand);
    assert.equal(div().clientWidth, 2);
    second.restore();
    assert.equal(div().clientWidth, 1);
    first.restore();
    assert.equal(div().clientWidth, 0);
    // Node runs a test's after-hooks first in, first out: the first stub goes while the second is still on.
    const earlier = stubSizes({ clientWidth: 1 }, hand);
    const later = stubSizes({ clientWidth: 2 }, hand);
    earlier.restore();
    assert.equal(div().clientWidth, 2);
    later.restore();
    assert.equal(div().clientWidth, 0);
  });

  test("an element's own answers go with the element, and the prototype is as it was", () => {
    const before = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight");
    boxOf(div(), { clientHeight: 3 });
    assert.deepEqual(Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight"), before);
  });

  test("withSizes answers while it runs, and puts the original back when it returns, throws or resolves", async () => {
    const before = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");
    assert.equal(withSizes({ clientWidth: 5 }, () => div().clientWidth), 5);
    assert.deepEqual(Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth"), before);
    assert.throws(() => withSizes({ clientWidth: 5 }, () => { throw new Error("boom"); }), /boom/);
    assert.deepEqual(Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth"), before);
    let during = 0;
    await withSizes({ clientWidth: 6 }, async () => { await Promise.resolve(); during = div().clientWidth; });
    assert.equal(during, 6);
    assert.deepEqual(Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth"), before);
    await assert.rejects(withSizes({ clientWidth: 7 }, async () => { throw new Error("late"); }), /late/);
    assert.deepEqual(Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth"), before);
  });

  test("called with no test, inside a test, it refuses", () => {
    assert.throws(() => stubSizes({ clientWidth: 1 }), /hand it `t`/);
  });
});
