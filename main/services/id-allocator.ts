// Hands out an id that has never been used before.
//
// PURE, so the rule is testable without a store: the caller owns persistence and
// passes the floor in, and gets the next floor back to save.
//
// Two independent inputs, because either alone is wrong:
//
//   THE FLOOR is a persisted high-water mark. It is what stops a deleted id
//   coming back — `max(existing) + 1` cannot know about something that is gone.
//
//   THE EXISTING IDS are the collision check. A floor can be STALE — a restored
//   backup carries a counter written before the ids in it — and issuing an id
//   that already exists is worse than reuse: two live things sharing a key that
//   slots.json, bookmarks and QR codes all treat as unique.

/** The number nextId reads out of an id, NaN for none. */
function idNumber(prefix: string, id: string): number {
  return parseInt(id.slice(prefix.length + 1), 10);
}

/**
 * The highest id number a restore takes, for a floor or an id. Far past any real
 * install, and far short of 2^53, where `n++` stops changing n and the collision
 * walk below never ends: a floor of 1e300, or a view numbered near 2^53, hung
 * the server on the second Add.
 */
export const MAX_ID_NUMBER = 1_000_000_000;

/** Whether an id of this kind is numbered past MAX_ID_NUMBER, read as nextId reads it. */
export function idNumberTooLarge(kind: IdKind, id: string): boolean {
  return idNumber(ID_KINDS[kind].prefix, id) > MAX_ID_NUMBER;
}

/** Whether a stored floor is one a restore may carry: a whole number up to MAX_ID_NUMBER. */
export function isUsableFloor(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_ID_NUMBER;
}

/**
 * The next id, and the floor to save after it.
 *
 * Counts on only from what it can count on from: a floor that is not isUsableFloor
 * (text from a hand edit, NaN, 2^53) is read as none, and an existing id numbered
 * past MAX_ID_NUMBER is still never reissued but is not counted on from. Either
 * one taken as it was made `n++` stop changing n, or never equal an id, and the
 * walk below never ended: the server hung on the second Add.
 */
export function nextId(
  prefix: string,
  existingIds: readonly string[],
  floor: number,
): { id: string; nextFloor: number } {
  const used = new Set(existingIds);
  const highest = existingIds
    .map((id) => idNumber(prefix, id))
    .filter((n) => Number.isFinite(n) && n <= MAX_ID_NUMBER);
  let n = Math.max(isUsableFloor(floor) ? floor : 0, highest.length > 0 ? Math.max(...highest) + 1 : 1);
  while (used.has(`${prefix}-${n}`)) n++;
  return { id: `${prefix}-${n}`, nextFloor: n + 1 };
}

/**
 * What each kind of id is called, and the lowest number it may ever use.
 *
 * `display-1` is the reserved primary output (PRIMARY_DISPLAY_ID), so created
 * displays start at display-2. Views have no reserved id.
 *
 * Kept here, beside the allocator, so the prefix and the floor cannot drift
 * apart in a caller that passes one without the other.
 */
export const ID_KINDS = {
  view: { prefix: "view", first: 1 },
  output: { prefix: "display", first: 2 },
} as const;

export type IdKind = keyof typeof ID_KINDS;

/**
 * The floor an install that has never recorded one should start from: the number
 * of the next id it would issue.
 *
 * A floor is only ever written when an id is ISSUED, so an install that upgrades
 * into this has ids and no floor. Its first allocation would then fall back to
 * the collision check alone — `max(existing) + 1` — and delete-then-create is
 * exactly the sequence that reaches it. One free reuse of the highest id, after
 * which it self-heals, which is precisely why nobody would report it.
 */
export function initialFloor(kind: IdKind, existingIds: readonly string[]): number {
  const { prefix, first } = ID_KINDS[kind];
  // `nextFloor` is one past the id this would issue, so the floor that issues it
  // is one less. Routed through nextId rather than reimplemented so the number
  // parsing and the collision walk cannot disagree with the allocator.
  return nextId(prefix, existingIds, first).nextFloor - 1;
}
