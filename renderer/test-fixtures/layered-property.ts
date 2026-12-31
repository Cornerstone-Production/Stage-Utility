// layered-property.ts — set a property on an object for the length of a test, and put back
// what was there, whatever order several of them are put back in.
//
// Node runs a test's `t.after` hooks in the order they were added, not last in first
// out, so two stand-ins for one property in a test (a file's own, then the one a base
// puts in for a test) would each put back what they found: the first would restore the
// original and the second would restore the first's stand-in, for good. Here each layer
// remembers what was under it, and taking one out from under another hands what it
// remembers to the one above, so the property ends as it began.
//
// TEST-ONLY: no `.test.` in the filename on purpose; see fake-event-source.ts.

import type { SuiteContext, TestContext } from "node:test";

interface Layer {
  /** What was on the object before this layer: the layer below, or the original. */
  was: PropertyDescriptor | undefined;
}

const stacks = new WeakMap<object, Map<string, Layer[]>>();

function apply(target: object, name: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(target, name, descriptor);
  else delete (target as Record<string, unknown>)[name];
}

/** Define `name` on `target` as `descriptor` (or take it away, when none), and return what puts it back. Twice is harmless. */
export function setProperty(target: object, name: string, descriptor: PropertyDescriptor | undefined): () => void {
  let byName = stacks.get(target);
  if (!byName) stacks.set(target, (byName = new Map()));
  let stack = byName.get(name);
  if (!stack) byName.set(name, (stack = []));
  const layer: Layer = { was: Object.getOwnPropertyDescriptor(target, name) };
  stack.push(layer);
  apply(target, name, descriptor);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const at = stack.indexOf(layer);
    if (at === stack.length - 1) apply(target, name, layer.was);
    else stack[at + 1].was = layer.was;
    stack.splice(at, 1);
  };
}

/** Run `fn` when the test ends. `t` is a test's context, or the one a beforeEach hook is handed,
 *  which the types call a test's or a suite's. A suite's own, which no test ends, is refused. */
export function endsWith(t: TestContext | SuiteContext, who: string, fn: () => void): void {
  if (!("after" in t) || t.name === "<root>") throw new Error(`${who} was handed the context of a file or a describe ("${t.name}"), which no one test ends: hand it a test's or a beforeEach hook's, or call it with none at the top of the file`);
  (t as TestContext).after(fn);
}
