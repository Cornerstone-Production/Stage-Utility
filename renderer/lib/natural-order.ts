// natural-order.ts — names in the order a person counts them: "SDI 2" before
// "SDI 10", which a plain string compare would not give.

const natural = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/**
 * Natural, case-blind order. Names the collator calls equal ("a" and "A") fall back to
 * code-unit order, so a sort never depends on its input order. `tiebreak: false` leaves
 * them equal, for a caller that breaks the tie on a key of its own.
 */
export function naturalCompare(a: string, b: string, { tiebreak = true }: { tiebreak?: boolean } = {}): number {
  const byName = natural.compare(a, b);
  if (byName !== 0 || !tiebreak) return byName;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
