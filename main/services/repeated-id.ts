// repeated-id.ts — an id a save would hold more than once, for lists other things name by id.

/**
 * The first id `ids` holds more times than `stored` already does, or undefined. A repeat
 * already stored (written by an older build) is not the save's to refuse: the operator
 * could not save anything else until it was gone, and has no control to remove it.
 */
export function addedRepeat(ids: readonly string[], stored: readonly string[]): string | undefined {
  const had = new Map<string, number>();
  for (const id of stored) had.set(id, (had.get(id) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const id of ids) {
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    if (n > 1 && n > (had.get(id) ?? 0)) return id;
  }
  return undefined;
}
