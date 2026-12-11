// qsys-group-chips.tsx — the component group chips over the allowlist and the control browser.

import { useState } from "react";

import { chipsOf, filterOf, type ComponentGroup } from "@main/types/qsys-groups";
import { ChipToggle } from "../components/ui";
import { cn } from "../lib/cn";
import { readStored, writeStored } from "../lib/safe-storage";

/** Where each view keeps its choice: one key per view, so choosing in one leaves the other. */
export const ALLOWLIST_GROUP_KEY = "qsys-allowlist-group";
export const BROWSER_GROUP_KEY = "qsys-browser-group";

/**
 * The view's chosen filter, kept under `key`. A kept group that no longer exists reads
 * as All, worked out on each render and never written back: groups that arrive after
 * the first render must still find the choice there.
 */
export function useGroupFilter(key: string, groups: readonly ComponentGroup[]): [string, (f: string) => void] {
  const [kept, setKept] = useState<string | null>(() => readStored(key, (raw) => raw, null));
  const choose = (f: string) => {
    setKept(f);
    // Storage can be blocked; the choice then lasts for the visit.
    writeStored(key, f);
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
  value: string;
  onChange: (f: string) => void;
  /** The control browser's smaller chips. */
  compact?: boolean;
}) {
  if (groups.length === 0) return null;
  return (
    <div role="group" aria-label="Show group" className="flex flex-wrap gap-1.5" data-qsys-group-chips>
      {chipsOf(names, groups).map((c) => {
        const on = c.filter === value;
        // The approved mockup's look: a soft accent fill with no outline when on, the field colour when off.
        const look = on ? "border-transparent bg-accent-soft text-accent-soft-fg" : "bg-field";
        return <ChipToggle key={c.label} label={c.label} count={c.count} on={on} onToggle={() => onChange(c.filter)} className={cn("text-caption1", compact && "px-2 py-[3px]", look)} />;
      })}
    </div>
  );
}
