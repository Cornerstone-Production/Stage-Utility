// element-asserts.ts — a failing assert on a page element names it, and does not print the page.
//
// Node describes both sides of a failed `assert.equal(el, null)`. A jsdom element leads to its
// document, and through React's own fields to the whole component tree, so one red test took
// 4.9 GB and most of a minute, enough to freeze a 16 GB machine. renderer/test-dom.ts calls
// this as it loads, so every test with a DOM has it and no test does anything for it.
//
// Every page test uses the methods of one strict `assert` object, so the comparing ones are
// replaced there. They pass and fail exactly what they did, and a failure is still
// Node's own. Only, where a side is or holds something jsdom made (an element, a node list, an
// event, the window), Node is handed its name instead.
//
// Not covered, and stopped only by the memory limit (scripts/test-memory.ts): an element further
// in than SEARCHED objects; `partialDeepStrictEqual`; the fields an error is matched on, as in
// `assert.throws(fn, { el: null })`; an error the test itself throws with an element among its
// fields; a check from `t.assert`, `new Assert()` or the loose `node:assert`. No page test uses
// one. `ok`, `match`, `ifError`, `throws` and `rejects` never print more than a few lines of it.

import { AssertionError, strict as assert } from "node:assert";
import { isDeepStrictEqual } from "node:util";

/** How many objects are looked through for an element before a failure is left to Node. */
const SEARCHED = 10_000;
/** How deep a list or plain object is written out. */
const DEPTH = 4;
const LONGEST = 200;

/** Whether jsdom made `value`: the window, a node of any document, or an instance of one of the window's classes. */
function isDomObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  const v = value as { window?: unknown; nodeType?: unknown; ownerDocument?: unknown; [Symbol.toStringTag]?: unknown };
  if (v.window === value) return true;
  if (typeof v.nodeType === "number" && "ownerDocument" in value) return true;
  const Class: unknown = (globalThis as unknown as { window?: Record<string, unknown> }).window?.[String(v[Symbol.toStringTag])];
  // The window also has the language's own classes, Map and Date among them.
  return typeof Class === "function" && value instanceof Class && !String(Class).includes("[native code]");
}

const cut = (s: string): string => (s.length > LONGEST ? `${s.slice(0, LONGEST)}…` : s);

/** An element's own tag and the start of its text; any other jsdom object by its kind. */
function named(value: object): string {
  const el = value as Partial<Element>;
  if (el.nodeType !== 1) return Object.prototype.toString.call(value);
  const tag = (el.cloneNode!(false) as Element).outerHTML.replace(/<\/[^>]*>$/, "");
  return cut(tag) + cut((el.textContent ?? "").replace(/\s+/g, " ").trim());
}

const isPlain = (value: object): boolean => {
  const proto: unknown = Object.getPrototypeOf(value);
  return Array.isArray(value) || proto === Object.prototype || proto === null;
};

/** Everything directly inside `value` that Node may print: what a getter would answer is not, so none is asked. */
function inside(value: object): unknown[] {
  if (Array.isArray(value)) return value;
  const own = Reflect.ownKeys(value).map((key) => Object.getOwnPropertyDescriptor(value, key)?.value as unknown);
  if (value instanceof Map) return [...own, ...[...value].flat()];
  if (value instanceof Set) return [...own, ...value];
  return own;
}

/** Whether `value` is or leads to something jsdom made, looked for nearest first. */
function holdsDomObject(value: unknown): boolean {
  const queue: unknown[] = [value];
  const seen = new Set<object>();
  for (let i = 0; i < queue.length && seen.size < SEARCHED; i++) {
    const v = queue[i];
    if (isDomObject(v)) return true;
    if (typeof v !== "object" || v === null || seen.has(v)) continue;
    seen.add(v);
    for (const each of inside(v)) queue.push(each);
  }
  return false;
}

/** `value` with every jsdom object told by name, and anything else holding one by its class: safe to print. */
function told(value: unknown, depth = DEPTH): unknown {
  if (isDomObject(value)) return named(value);
  if (typeof value !== "object" || value === null || !holdsDomObject(value)) return value;
  if (depth === 0 || !isPlain(value)) return `[${value.constructor?.name ?? "Object"} holding an element]`;
  if (Array.isArray(value)) return value.map((v) => told(v, depth - 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, told(v, depth - 1)]));
}

type Compare = (actual: unknown, expected: unknown) => boolean;
const not = (same: Compare): Compare => (a, b) => !same(a, b);

/** Each comparing method of the strict assert, and when it passes. */
const PASSES: Record<string, Compare> = {
  equal: Object.is,
  strictEqual: Object.is,
  notEqual: not(Object.is),
  notStrictEqual: not(Object.is),
  deepEqual: isDeepStrictEqual,
  deepStrictEqual: isDeepStrictEqual,
  notDeepEqual: not(isDeepStrictEqual),
  notDeepStrictEqual: not(isDeepStrictEqual),
};

let installed = false;

export function nameElementsInFailures(): void {
  if (installed) return;
  installed = true;
  const methods = assert as unknown as Record<string, (...args: unknown[]) => void>;
  for (const [name, passes] of Object.entries(PASSES)) {
    const original = methods[name]!;
    methods[name] = (...args: unknown[]): void => {
      if (args.length < 2) return original(...args);
      const [actual, expected, ...message] = args;
      if (passes(actual, expected)) return;
      const names = namesOf(actual, expected);
      if (names) {
        // Node's own failure, of the names in place of the elements.
        original(...names, ...message);
        // Still here: two elements that read the same are not equal, or one list was the same list.
        if (name.startsWith("not")) original(names[0], names[0], ...message);
        else original(names[0], { "another, which reads the same": names[1] }, ...message);
      } else original(...args);
      throw new AssertionError({ message: `${name} failed, and then passed: a value changed as it was read` });
    };
  }
}

/** Both sides with their elements told by name, or nothing when neither holds one or a value will not be read. */
function namesOf(actual: unknown, expected: unknown): [unknown, unknown] | undefined {
  try {
    return holdsDomObject(actual) || holdsDomObject(expected) ? [told(actual), told(expected)] : undefined;
  } catch {
    return undefined;
  }
}
