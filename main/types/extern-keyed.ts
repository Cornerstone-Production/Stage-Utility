// A key from a file or request can resolve to a truthy inherited member on a
// plain object, even when the registry has no such entry. Give the table a null
// prototype so every bracket lookup and `in` test sees only registered keys.
//
// The table stays an object because callers enumerate it with Object.values
// and Object.entries. Use Object.hasOwn to check ownership and compare
// `{ ...table }` with plain objects in deepStrictEqual.

/**
 * The same table, with no prototype behind it.
 *
 * Wrap EVERY registry looked up by a key that arrived from disk, from HTTP or
 * off the LAN. `extern-keyed.test.ts` asserts the exact set that is wrapped.
 */
export function externKeyed<T extends object>(entries: T): T {
  // Object.assign copies own enumerable properties only, so nothing from the
  // literal's own prototype comes across either.
  return Object.assign(Object.create(null) as T, entries);
}
