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

/**
 * `table[key]` when `key` is the table's own, else undefined: for a record that
 * came over the wire as JSON (and so has a prototype) looked up by text from
 * outside, such as a URL path segment.
 *
 * `hasOwnProperty.call`, not `Object.hasOwn`: this runs on stage displays whose
 * browsers can predate it.
 */
export function ownEntry<V>(table: Readonly<Record<string, V>> | null | undefined, key: string): V | undefined {
  return table && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}
