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

/**
 * This IS the DataStore — there is no wrapper.
 *
 * The object that used to sit here forwarded load() and save() verbatim and
 * added nothing else, in seven files. It had to be edited every time the store's
 * own API grew, and it hid update() and reload() from callers for no reason.
 */
export const layoutGroupsStore = new DataStore<LayoutGroup[]>("layout-groups.json", [], "config", { restoreCheck });
