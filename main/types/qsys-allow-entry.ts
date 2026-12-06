// qsys-allow-entry.ts — the allowlist entry a control gets when it is added from
// the Core's catalog. One rule, imported by the server (an "add all of a panel's
// controls") and by /qsys/manage (Add a control), so a control added either way
// lands identically.

import { isMeterComponent, isMeterControl, unwritableReason, type AllowEntry, type QsysControlFacts } from "./qsys";

/** The longest label an allowlist entry may carry. */
export const MAX_LABEL = 120;

/** What a catalog control must say for an entry to be built from it. */
export interface CatalogRange {
  Name: string;
  ValueMin?: number;
  ValueMax?: number;
}

/**
 * The entry for a control added from the catalog: labelled "<component> <control>"
 * (two components' `gain` stay apart; cut to MAX_LABEL), limited to the Core's own
 * range (null when it reports none, or only half of one), no confirm.
 */
export function allowEntryFor(component: string, c: CatalogRange): AllowEntry {
  const ranged = Number.isFinite(c.ValueMin) && Number.isFinite(c.ValueMax) && c.ValueMin! <= c.ValueMax!;
  return {
    component,
    control: c.Name,
    label: `${component} ${c.Name}`.slice(0, MAX_LABEL),
    min: ranged ? c.ValueMin! : null,
    max: ranged ? c.ValueMax! : null,
    confirm: "none",
  };
}

/**
 * The entry a control would get if allowed from the catalog, or null when the writer
 * would not accept it under that entry: read-only (the writer's own rule,
 * unwritableReason), a number the Core gives no range (an entry's range is the Core's
 * own, and a number is unwritable without one), or a meter. A meter is a level, not a
 * setting a panel drives, and so is everything on a meter component (its `hold.time`
 * included). The one rule "Allow it", "Allow all of a component" and "Allow every
 * writable control" share, on the server that adds them and in the browser that
 * offers them.
 */
export function allowableEntry(componentType: string, component: string, c: CatalogRange & QsysControlFacts & { Type?: string }): AllowEntry | null {
  return unallowableReason(componentType, c) === null ? allowEntryFor(component, c) : null;
}

/** Why `allowableEntry` refuses a control, or null when it does not. */
export function unallowableReason(componentType: string, c: CatalogRange & QsysControlFacts & { Type?: string }): "read-only" | "meter" | "no-range" | null {
  if (isMeterComponent(componentType) || isMeterControl(componentType, { Name: c.Name, Type: String(c.Type ?? "") })) return "meter";
  return unwritableReason(c, allowEntryFor("", c));
}
