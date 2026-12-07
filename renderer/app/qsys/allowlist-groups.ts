// allowlist-groups.ts — the allowlist as the manage page shows it: entries grouped under
// their component, searched, and told apart from the saved list. Pure: the stored array is
// never reordered (a save sends it in the order it was read), the grouping is only a view.

import { addressKey, componentTypeText, type AllowEntry } from "@main/types/qsys";
import { naturalCompare } from "../../lib/natural-order";

/** The localStorage key holding the Code Names of the groups the operator left open. */
export const OPEN_KEY = "qsys-allowlist-open";

export interface AllowItem {
  entry: AllowEntry;
  /** addressKey of the entry: what an edit or a removal names it by. */
  key: string;
}

export interface AllowGroup {
  component: string;
  /** The component's type in plain words, or null when the Core's catalog does not list it. */
  type: string | null;
  items: AllowItem[];
}

/** Entries grouped by component, groups and the controls in them in natural order. `typeOf` maps a Code Name to the Core's raw component type. */
export function groupEntries(entries: readonly AllowEntry[], typeOf: ReadonlyMap<string, string>): AllowGroup[] {
  const groups = new Map<string, AllowGroup>();
  for (const entry of entries) {
    let g = groups.get(entry.component);
    if (!g) {
      const raw = typeOf.get(entry.component);
      g = { component: entry.component, type: raw === undefined ? null : componentTypeText(raw), items: [] };
      groups.set(entry.component, g);
    }
    g.items.push({ entry, key: addressKey(entry) });
  }
  for (const g of groups.values()) g.items.sort((a, b) => naturalCompare(a.entry.control, b.entry.control));
  return [...groups.values()].sort((a, b) => naturalCompare(a.component, b.component));
}

/** What the search box means: trimmed, case-blind. Empty is no search. */
export const needleOf = (query: string): string => query.trim().toLowerCase();

/** The controls a group shows for a search, or null when it is hidden. A hit on the Code Name or the type shows every control; a hit only on control names shows just those (`partial`, unless that is all of them). */
export function viewOf(g: AllowGroup, needle: string): { items: AllowItem[]; partial: boolean } | null {
  if (!needle) return { items: g.items, partial: false };
  if (g.component.toLowerCase().includes(needle) || (g.type ?? "").toLowerCase().includes(needle)) return { items: g.items, partial: false };
  const items = g.items.filter((i) => i.entry.control.toLowerCase().includes(needle));
  return items.length > 0 ? { items, partial: items.length < g.items.length } : null;
}

/** `text` cut into runs, those that match the needle marked. Nothing is marked when lower-casing changes the text's length ("İ"): a hit's place in the lower-cased text would be off in the original. */
export function matchRuns(text: string, needle: string): { text: string; hit: boolean }[] {
  const low = text.toLowerCase();
  if (!needle || low.length !== text.length) return [{ text, hit: false }];
  const runs: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (let j = low.indexOf(needle, at); j >= 0; j = low.indexOf(needle, at)) {
    if (j > at) runs.push({ text: text.slice(at, j), hit: false });
    runs.push({ text: text.slice(j, j + needle.length), hit: true });
    at = j + needle.length;
  }
  if (at < text.length) runs.push({ text: text.slice(at), hit: false });
  return runs;
}

/** The keys of the entries the edits changed: new to the list, or different from the saved entry. */
export function editedKeys(entries: readonly AllowEntry[], saved: readonly AllowEntry[]): Set<string> {
  const before = new Map(saved.map((e) => [addressKey(e), JSON.stringify(e)]));
  const out = new Set<string>();
  for (const e of entries) if (before.get(addressKey(e)) !== JSON.stringify(e)) out.add(addressKey(e));
  return out;
}

/** The stored open groups: an array of Code Names. Anything else is nothing open. */
export function parseOpen(raw: string | null): string[] {
  if (raw === null) return [];
  const v: unknown = JSON.parse(raw);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}
