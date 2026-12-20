// Persists named, reusable layout "groups" — a single object (typically a
// container + its children) that can be inserted into any custom View. Global,
// like layout templates (not per service type or view).

import type { LayoutGroup } from "../types/stage.js";
import { DataStore } from "./data-store.js";
import { isRecord } from "../types/is-record.js";
import { checked, libraryEntries } from "./restore-check.js";

/** POST /api/layout-groups, restored around: see libraryEntries. A stored
 *  group is held to an object, as it always was; the route holds a new one to
 *  isLayoutObjectBody. */
const restoreCheck = checked((raw) => libraryEntries(raw, "the layout groups", "saved group", (g) => isRecord(g.object)));

export const layoutGroupsStore = new DataStore<LayoutGroup[]>("layout-groups.json", [], "config", { restoreCheck });
