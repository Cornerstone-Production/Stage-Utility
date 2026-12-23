// Persists named, reusable layout "groups" — a single object (typically a
// container + its children) that can be inserted into any custom View. Global,
// like layout templates (not per service type or view).

import type { LayoutGroup } from "../types/stage.js";
import { DataStore, keepUnreadableEntries } from "./data-store.js";
import { isRecord } from "../types/is-record.js";
import { checked, libraryEntries, libraryProblem } from "./restore-check.js";

const FILE = "layout-groups.json";

/** POST /api/layout-groups, restored around: see libraryEntries. A stored
 *  group is held to an object, as it always was; the route holds a new one to
 *  isLayoutObjectBody. */
const restoreCheck = checked((raw, _leaveOut, kept) => libraryEntries(raw, "the layout groups", "saved group", (g) => isRecord(g.object), FILE, kept));

export const layoutGroupsStore = new DataStore<LayoutGroup[]>(FILE, [], "config", {
  restoreCheck,
  keep: keepUnreadableEntries(FILE, "layout-library", libraryProblem),
});
