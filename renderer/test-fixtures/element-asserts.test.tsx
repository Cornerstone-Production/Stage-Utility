// A failing assert on a page element says which element, whichever way it is written, and never
// prints the page (element-asserts.ts). Loaded through test-dom.ts alone, as every DOM test has it.

import assert, { Assert, AssertionError } from "node:assert/strict";
import { strict as named } from "node:assert";
import { after, test } from "node:test";

import { installRenderDom } from "../test-dom.js";
import { appProviders } from "./app-providers.js";

const teardown = installRenderDom();
const { render } = await appProviders();
after(teardown);

class Held {
  constructor(readonly el: Element) {}
}

const NOTE = '<p id="note" data-also-on="">Also on Lobby';
/** A page React drew, so its elements carry React's fields, which lead to the whole tree. */
function page() {
  const { container } = render(
    <div>
      <p id="note" data-also-on="">Also on <b>Lobby</b></p>
      <button type="button">Save</button>
    </div>,
  );
  return { container, note: container.querySelector("#note")!, save: container.querySelector("button")! };
}

function failure(check: () => void): AssertionError {
  try {
    check();
  } catch (err) {
    assert.ok(err instanceof AssertionError, String(err));
    return err;
  }
  throw new Error("the check passed");
}

test("every comparing check names the element it found, wherever the element sits", () => {
  const { note, save, container } = page();
  const twin = note.cloneNode(true);
  const SAVE = '<button type="button">Save';
  const same = (e: unknown) => ({ "another, which reads the same": e });
  const forms: [() => void, unknown, unknown][] = [
    [() => assert.equal(note, null), NOTE, null],
    [() => assert.equal(null, note), null, NOTE],
    [() => assert.equal(note, undefined), NOTE, undefined],
    [() => assert.equal(note, twin), NOTE, same(NOTE)],
    [() => assert.strictEqual(note, save), NOTE, SAVE],
    [() => assert.notEqual(note, note), NOTE, NOTE],
    [() => assert.notStrictEqual(note, note), NOTE, NOTE],
    [() => assert.deepEqual(note, null), NOTE, null],
    [() => assert.deepEqual([note, 1], []), [NOTE, 1], []],
    [() => assert.deepEqual([note], [save]), [NOTE], [SAVE]],
    [() => assert.deepStrictEqual({ at: { el: note } }, {}), { at: { el: NOTE } }, {}],
    [() => assert.notDeepEqual([note], [note]), [NOTE], [NOTE]],
    [() => assert.notDeepStrictEqual([note], [note]), [NOTE], [NOTE]],
    [() => assert.deepEqual([[[{ el: [note] }]]], []), [[[{ el: "[Array holding an element]" }]]], []],
    [() => assert.deepEqual(new Map([["a", note]]), new Map()), "[Map holding an element]", new Map()],
    [() => assert.deepEqual({ held: new Held(note) }, {}), { held: "[Held holding an element]" }, {}],
    [() => assert.equal(container.querySelectorAll("p"), null), "[object NodeList]", null],
    [() => assert.equal(new window.Event("x"), null), "[object Event]", null],
    [() => assert.equal(window, null), "[object Window]", null],
    [() => assert.equal(document, null), "[object Document]", null],
    [() => named.equal(note, null), NOTE, null],
  ];
  for (const [check, actual, expected] of forms) {
    const err = failure(check);
    assert.deepEqual([err.actual, err.expected], [actual, expected], String(check));
    assert.ok(err.message.length < 1000, `${String(check)} said ${err.message.length} characters`);
  }
  assert.match(failure(() => assert.equal(note, null)).message, /<p id="note" data-also-on="">Also on Lobby/);
});

test("the test's own message is kept, as text, as a function and as an error", () => {
  const { note } = page();
  assert.match(failure(() => assert.equal(note, null, "the note outlived the board")).message, /^the note outlived the board/);
  assert.match(failure(() => assert.equal(note, null, () => "made late")).message, /^made late/);
  const own = new TypeError("mine");
  assert.throws(() => assert.equal(note, null, own), own);
});

test("no check changes its result: each passes, or fails with the type and code, as Node's own does", () => {
  const { note, save, container } = page();
  const node = new Assert({ strict: true });
  const date = new Date(0);
  const values: unknown[] = [
    note, container.querySelector("#note"), save, container.querySelectorAll("p"), document, [note], [note], [save], { el: note }, { el: save },
    new Map([["a", 1]]), new Map([["a", 1]]), new Set([1]), new Held(null as never), date, new Date(0), /x/, /x/g, new Error("a"), new Error("a"),
    null, undefined, 0, -0, NaN, 1, 1n, "1", "", true, false, [], {}, [1], [1, undefined], new Array(2), { a: undefined }, Object.create(null), () => 1, Symbol.for("a"),
  ];
  const methods = ["equal", "notEqual", "strictEqual", "notStrictEqual", "deepEqual", "notDeepEqual", "deepStrictEqual", "notDeepStrictEqual"] as const;
  // Whether each fails with an element among its values is asked of Node without printing it.
  const quiet = new Error("failed");
  let failed = 0;
  for (const method of methods) {
    for (const [i, a] of values.entries()) {
      for (const [j, b] of values.entries()) {
        const outcome = (on: Pick<typeof assert, typeof method>, message?: Error): unknown => {
          try {
            if (message) on[method](a, b, message);
            else on[method](a, b);
            return "passed";
          } catch (err) {
            return err;
          }
        };
        const expected = outcome(node, quiet);
        const got = outcome(assert);
        if (expected === "passed") assert.equal(got === "passed", true, `${method} of values ${i} and ${j} no longer passes`);
        else {
          assert.equal(got instanceof AssertionError && got.code === "ERR_ASSERTION", true, `${method} of values ${i} and ${j}: ${String(got)}`);
          assert.equal(outcome(assert, quiet) === quiet, true, "the test's own error is not what is thrown");
          failed++;
        }
      }
    }
  }
  assert.ok(failed > 1000, `only ${failed} failed, so little was compared`);
});

test("a check on an element that passes still passes", () => {
  const { note, save, container } = page();
  assert.equal(note, container.querySelector("#note"));
  assert.equal(container.querySelector("#none"), null);
  assert.notEqual(note, save);
  assert.notEqual(note, null);
  assert.deepEqual([note, save], [note, save]);
  assert.notDeepEqual([note], []);
});

test("a check with no element in it fails as Node says it", () => {
  assert.match(failure(() => assert.deepEqual({ a: 1 }, { a: 2 })).message, /^Expected values to be strictly deep-equal:/);
  assert.match(failure(() => assert.equal(1, 2)).message, /^Expected values to be strictly equal:/);
  assert.match(failure(() => assert.equal(1, 2, "said")).message, /^said/);
  assert.throws(() => (assert.equal as (a: unknown) => void)(undefined), { code: "ERR_MISSING_ARGS" });
});
