// What is ticked in a list of screens and views, and what each tick brings with it. The
// export picker asks it about the screens here, the import review about those in a file.

import { collectRefs } from "@main/services/view-refs";
import type { View } from "@main/types/views";

export interface BundleSelection {
  screens: ReadonlySet<string>;
  /** The views in their own right: one that only comes with something else is not here. */
  views: ReadonlySet<string>;
}

type ShownBy = { id: string; name: string; viewId: string | null };

/** `set` with `id` in it, or without. */
export function withTick(set: ReadonlySet<string>, id: string, on: boolean): ReadonlySet<string> {
  const next = new Set(set);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}

/** The views the selection starts from: what its screens show, then the views ticked themselves. */
export function selectedRoots(screens: readonly ShownBy[], views: readonly View[], chosen: BundleSelection): string[] {
  const here = new Set(views.map((v) => v.id));
  const shown = screens.flatMap((s) => (chosen.screens.has(s.id) && s.viewId !== null ? [s.viewId] : []));
  return [...new Set([...shown, ...chosen.views])].filter((id) => here.has(id));
}

/**
 * What brings each view along whether or not it is ticked itself, by name: the ticked
 * screens that show it, or failing those the selected views that embed it. A view that is
 * not in the map is only there if it is ticked.
 */
export function broughtBy(screens: readonly ShownBy[], views: readonly View[], chosen: BundleSelection): Map<string, string[]> {
  const byScreen = new Map<string, string[]>();
  for (const s of screens) {
    if (chosen.screens.has(s.id) && s.viewId !== null) byScreen.set(s.viewId, [...(byScreen.get(s.viewId) ?? []), s.name]);
  }
  const names = new Map(views.map((v) => [v.id, v.name]));
  const byView = new Map<string, string[]>();
  for (const root of selectedRoots(screens, views, chosen)) {
    for (const id of collectRefs(views, root).embeddedViewIds) byView.set(id, [...(byView.get(id) ?? []), names.get(root)!]);
  }
  return new Map([...byView, ...byScreen]);
}
