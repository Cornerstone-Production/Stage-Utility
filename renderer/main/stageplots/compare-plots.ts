// compare-plots.ts — two versions of one plot's items side by side: which differ, and what a
// save did to them, in words. Pure. Items are compared as they are drawn and read (resolveItems:
// a linked point by the name and colour its device gives it), so a link that moved and shows the
// same is no difference. See docs/features/stageplots.md#save-and-discard.

import { sameJson } from "@main/services/canonical-json";
import { joinWithAnd, plural } from "@main/services/plural";
import type { PlotItem } from "@main/types/stageplots";

import { TYPE_NAMES, itemKindName } from "./symbols";

/** The most items a sentence names before it counts the rest. */
const MAX_NAMES = 5;

function sameShown(a: PlotItem, b: PlotItem): boolean {
  return a === b || sameJson({ ...a, patchLink: undefined }, { ...b, patchLink: undefined });
}

/** Whether an item's place is all that differs: its position, or a cable's points. */
function onlyMoved(a: PlotItem, b: PlotItem): boolean {
  const place = a.type === "cable" ? { x: 0, y: 0, w: 0, h: 0, points: [] } : { x: 0, y: 0 };
  return sameShown({ ...a, ...place }, { ...b, ...place });
}

/** The ids of the items that are in one list and not the other, or not the same in both. */
export function differingIds(a: readonly PlotItem[], b: readonly PlotItem[]): Set<string> {
  const ids = new Set(b.map((it) => it.id));
  const inB = new Map(b.map((it) => [it.id, it]));
  for (const it of a) {
    const other = inB.get(it.id);
    if (!other) ids.add(it.id);
    else if (sameShown(it, other)) ids.delete(it.id);
  }
  return ids;
}

/** What took `before` to `after`, each item once, in the order a sentence says them. */
function changes(before: readonly PlotItem[], after: readonly PlotItem[]): { verb: string; items: PlotItem[] }[] {
  const was = new Map(before.map((it) => [it.id, it]));
  const is = new Set(after.map((it) => it.id));
  const kept = after.filter((it) => was.has(it.id) && !sameShown(it, was.get(it.id)!));
  return [
    { verb: "moved", items: kept.filter((it) => onlyMoved(it, was.get(it.id)!)) },
    { verb: "changed", items: kept.filter((it) => !onlyMoved(it, was.get(it.id)!)) },
    { verb: "added", items: after.filter((it) => !was.has(it.id)) },
    { verb: "removed", items: before.filter((it) => !is.has(it.id)) },
  ].filter((g) => g.items.length > 0);
}

/** An item in a sentence: its label, or what it is ("a box") when it has none. */
function nameOf(it: PlotItem): string {
  const label = it.label.trim();
  if (label) return label;
  const kind = (it.type === "text" ? TYPE_NAMES[it.textKind ?? "label"] : itemKindName(it)).toLowerCase();
  return `${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind}`;
}

/** "1 item differs. If it is on this plot, it is outlined." for the line over a plot being compared. */
export function differLine(count: number): string {
  if (count === 0) return "The same items, in a different order or with different links.";
  return count === 1 ? "1 item differs. If it is on this plot, it is outlined." : `${count} items differ. The ones on this plot are outlined.`;
}

/**
 * What saving `mine` over `saved` replaces. `when` is the save's time as a sentence has it ("at
 * 9:12 AM"), or null when it is not known. `base` is what that save was made over, so the items
 * named are the ones it touched; null when it is not known, and the ones that differ are named.
 */
export function replacesLine({ when, base, mine, saved }: { when: string | null; base: readonly PlotItem[] | null; mine: readonly PlotItem[]; saved: readonly PlotItem[] }): string {
  const plot = when ? `It replaces the plot saved ${when}` : "It replaces the saved plot";
  if (!base) {
    const ids = differingIds(mine, saved);
    // The saved plot's own names first: it is what goes.
    const all = [...saved, ...mine.filter((it) => !saved.some((s) => s.id === it.id))].filter((it) => ids.has(it.id));
    if (all.length === 0) return `${plot}.`;
    const names = all.slice(0, MAX_NAMES).map(nameOf);
    if (all.length > MAX_NAMES) names.push(plural(all.length - MAX_NAMES, "more item"));
    return `${plot}. ${joinWithAnd(names)} ${all.length === 1 ? "is" : "are"} different there.`;
  }
  let left = MAX_NAMES;
  const clauses: string[] = [];
  const groups = changes(base, saved);
  for (const { verb, items } of groups) {
    const named = items.slice(0, left);
    left -= named.length;
    if (named.length > 0) clauses.push(`${joinWithAnd(named.map(nameOf))}, which ${clauses.length === 0 ? "that save" : "it"} ${verb}`);
  }
  if (clauses.length === 0) return `${plot}.`;
  const more = groups.reduce((n, g) => n + g.items.length, 0) - MAX_NAMES;
  if (more > 0) clauses.push(plural(more, "more item"));
  return `${plot}, including ${clauses.length < 2 ? clauses[0] : `${clauses.slice(0, -1).join(", ")}, and ${clauses.at(-1)}`}.`;
}
