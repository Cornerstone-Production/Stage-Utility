// plural.ts — `1 feed` / `2 feeds`, and `a, b and c`, for a sentence an operator reads.
// Importable from the renderer too (@main/services/plural), like clamp.ts.

/** `n` and `one`, with an "s" unless `n` is 1. `many` for a word that does not
 *  take one: `plural(2, "feed has", "feeds have")` reads "2 feeds have". */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "a" / "a and b" / "a, b and c": the house style every list-of-names
 *  sentence in the app reads in, no Oxford comma, and never dangling on a list
 *  of zero or one. */
export function joinWithAnd(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
