// qsys-group-chips.tsx — the filter chips over component groups (main/types/qsys-groups.ts):
// All, each group with its count, then Not in a group. The allowlist on /qsys/manage
// and the control browser each keep their own choice in this browser. With no group
// set there are no chips, and both views list every component as they always have.

import { useState } from "react";

import { chipsOf, filterOf, storedFilter, type ComponentGroup, type GroupFilter } from "@main/types/qsys-groups";
import { ChipToggle } from "../components/ui";
import { readStored, writeStored } from "../lib/safe-storage";

/** Where each view keeps its choice: one key per view, so choosing in one leaves the other. */
export const ALLOWLIST_GROUP_KEY = "qsys-allowlist-group";
export const BROWSER_GROUP_KEY = "qsys-browser-group";

/**
 * The view's chosen filter, kept under `key`. A kept group that no longer exists reads
 * as All, worked out on each render and never written back: groups that arrive after
 * the first render must still find the choice there.
 */
export function useGroupFilter(key: string, groups: readonly ComponentGroup[]): [GroupFilter, (f: GroupFilter) => void] {
  const [kept, setKept] = useState<string | null>(() => readStored(key, (raw) => raw, null));
  const choose = (f: GroupFilter) => {
    const v = storedFilter(f);
    setKept(v);
    // Storage can be blocked; the choice then lasts for the visit.
    writeStored(key, v);
  };
  return [filterOf(kept, groups), choose];
}

/** What a view says while the groups could not be read: it then lists every component. */
export const GROUPS_UNREAD_TEXT = "The component groups could not be read, so every component is listed. See /log.";

/** The chips over `names`, the Code Names the view lists. Nothing while no group is set. */
export function GroupChips({
  names,
  groups,
  value,
  onChange,
  compact = false,
}: {
  names: readonly string[];
  groups: readonly ComponentGroup[];
  value: GroupFilter;
  onChange: (f: GroupFilter) => void;
  /** The control browser's smaller chips. */
  compact?: boolean;
}) {
  if (groups.length === 0) return null;
  const chosen = storedFilter(value);
  return (
    <div role="group" aria-label="Show group" className="flex flex-wrap gap-1.5" data-qsys-group-chips>
      {chipsOf(names, groups).map((c) => {
        const id = storedFilter(c.filter);
        return <ChipToggle key={id} variant="soft" label={c.label} count={c.count} on={id === chosen} onToggle={() => onChange(c.filter)} className={compact ? "px-2 py-[3px] text-caption1" : "text-caption1"} />;
      })}
    </div>
  );
}
