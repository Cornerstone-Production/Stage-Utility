// layout-object.ts — the one test for "is this a layout object a reader can
// draw", shared by the routes (isLayoutBody in views.ts) and the tree walkers
// (layout-walk.ts), so the two cannot disagree on what a layout holds.
//
// Lives in main/types, not main/services: views.ts asks it, and a type module
// never imports from services.

import { isRecord } from "./is-record.js";
import type { LayoutObject } from "./views.js";

/** A record with a `config` record. Anything else (a hand-edited or restored
 *  file: `null`, `config: null`, `config: []`) is no layout object any reader
 *  can draw: a route refuses it, a walker skips it, and a callback reading
 *  `o.config.type` on it once made every boot exit. */
export function isWalkable(o: unknown): o is LayoutObject {
  return isRecord(o) && isRecord(o.config);
}
