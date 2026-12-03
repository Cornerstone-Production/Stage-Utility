// A slots widget the layout editor saved in the shape before boards ("Define here"
// or "Embed a view") comes back from the server pointed at a board; the editor
// adopts that pointer so the widget does not keep the old shape until reopened.

import { mapLayoutObjects, walkLayoutObjects } from "@main/services/layout-walk";
import type { LayoutObject, LayoutObjectConfig } from "@main/types/stage";

/**
 * The editor's objects with each slots widget it sent in the shape before boards
 * (a "Define here" or "Embed a view" choice) taking the board pointer the saved
 * layout gave it. Without this the widget keeps reading as "save to copy" until
 * the editor is reopened. Answers `local` itself when nothing changed.
 */
export function adoptSavedGridPointers(local: LayoutObject[], saved: readonly LayoutObject[]): LayoutObject[] {
  const savedConfig = new Map<string, LayoutObjectConfig>();
  walkLayoutObjects(saved, (o) => {
    if (o.config.type === "slots-grid") savedConfig.set(o.id, o.config);
  });
  return mapLayoutObjects(local, (o) => {
    const fresh = savedConfig.get(o.id);
    return o.config.type === "slots-grid" && "source" in o.config && fresh && !("source" in fresh) ? { ...o, config: fresh } : o;
  });
}
