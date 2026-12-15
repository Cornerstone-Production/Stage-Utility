// Persists named, reusable custom-layout templates (a library, global — not per
// service type or view).

import type { LayoutTemplate } from "../types/stage.js";
import { isLayoutShape } from "../types/views.js";
import { DataStore } from "./data-store.js";
import { checked, libraryEntries } from "./restore-check.js";

/** POST /api/layout-templates, restored around: see libraryEntries. A stored
 *  layout is held to isLayoutShape, as a stored view's is. */
const restoreCheck = checked((raw) => libraryEntries(raw, "the layout templates", "saved layout", (t) => isLayoutShape(t.layout)));

/**
 * This IS the DataStore — there is no wrapper.
 *
 * The object that used to sit here forwarded load() and save() verbatim and
 * added nothing else, in seven files. It had to be edited every time the store's
 * own API grew, and it hid update() and reload() from callers for no reason.
 */
export const layoutTemplatesStore = new DataStore<LayoutTemplate[]>("layout-templates.json", [], "config", { restoreCheck });
