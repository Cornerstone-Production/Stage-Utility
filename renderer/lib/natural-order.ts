// natural-order.ts — names in the order a person counts them: "SDI 2" before
// "SDI 10", which a plain string compare would not give.

const natural = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** Natural, case-blind order; names the collator calls equal ("a" and "A") fall back to code-unit order so a sort never depends on its input order. */
export function naturalCompare(a: string, b: string): number {
  return natural.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}
