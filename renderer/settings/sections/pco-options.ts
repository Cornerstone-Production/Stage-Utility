// A picker whose options are read live from Planning Center, so a rename shows. A
// stored choice PCO no longer offers is kept and marked, never dropped. Live first,
// missing after.

import type { MultiSelectOption } from "../../components/ui";

/** Appended to a stored choice Planning Center no longer offers. */
export const NOT_OFFERED = "(not in Planning Center)";

/**
 * What PCO offers, plus any stored choice it no longer does, marked.
 *
 * @param offered what PCO returned just now.
 * @param chosen  what is stored on the view or in settings.
 * @param id      the value MultiSelect works in — PCO's id, or the name itself
 *                where the name IS the stored value.
 * @param label   what the operator reads. It has to answer for a missing choice
 *                too, which is why a stored NAME is worth keeping beside an id:
 *                without one a deleted tag shows as a hex string.
 */
export function optionsFor<T>(
  offered: readonly T[],
  chosen: readonly T[],
  { id, label }: { id: (item: T) => string; label: (item: T) => string },
): MultiSelectOption[] {
  const live = new Set(offered.map(id));
  const missing = chosen.filter((c) => !live.has(id(c)));
  return [
    ...offered.map((o) => ({ value: id(o), label: label(o) })),
    ...missing.map((c) => ({ value: id(c), label: `${label(c)} ${NOT_OFFERED}` })),
  ];
}

/**
 * The saved service types Planning Center no longer lists, each as a type named by its
 * id and marked. None while `listed` is null: a list that is loading, could not be read,
 * or has no Planning Center behind it says nothing about what is gone from it.
 */
export function goneTypes(saved: readonly string[], listed: readonly { id: string }[] | null): { id: string; name: string }[] {
  if (!listed) return [];
  return [...new Set(saved)]
    .filter((id) => !listed.some((t) => t.id === id))
    .map((id) => ({ id, name: `${id} ${NOT_OFFERED}` }));
}
