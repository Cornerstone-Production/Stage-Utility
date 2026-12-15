/**
 * The smallest and largest of a list, found with a loop.
 *
 * `Math.max(...values)` passes one argument per element, and V8 throws
 * "Maximum call stack size exceeded" past roughly 120,000 of them. A long
 * recording's samples reach that, so anything that reads the extent of data a
 * recording produced goes through here. An empty list gives `Infinity` and
 * `-Infinity`, as the spread forms do.
 */
export function minOf(values: readonly number[]): number {
  let lo = Infinity;
  for (const v of values) if (v < lo) lo = v;
  return lo;
}

export function maxOf(values: readonly number[]): number {
  let hi = -Infinity;
  for (const v of values) if (v > hi) hi = v;
  return hi;
}
