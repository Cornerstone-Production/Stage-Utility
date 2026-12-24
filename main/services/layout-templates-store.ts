// Persists named, reusable custom-layout templates (a library, global — not per
// service type or view).

import type { LayoutTemplate } from "../types/stage.js";
import { isLayoutShape } from "../types/views.js";
import { DataStore, keepUnreadableEntries } from "./data-store.js";
import { checked, libraryEntries, libraryProblem } from "./restore-check.js";

const FILE = "layout-templates.json";

/** POST /api/layout-templates, restored around: see libraryEntries. A stored
 *  layout is held to isLayoutShape, as a stored view's is. */
const restoreCheck = checked((raw, _leaveOut, kept) => libraryEntries(raw, "the layout templates", "saved layout", (t) => isLayoutShape(t.layout), FILE, kept));

export const layoutTemplatesStore = new DataStore<LayoutTemplate[]>(FILE, [], "config", {
  restoreCheck,
  keep: keepUnreadableEntries(FILE, "layout-library", libraryProblem),
});
