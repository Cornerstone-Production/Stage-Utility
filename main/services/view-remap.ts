// Give an imported bundle ids of its own.
//
// layout-clone already mints fresh OBJECT ids and hands back the map. What it
// does not do is rewrite the references INSIDE config — it shallow-copies that
// object — which is correct when duplicating a view in place and wrong when
// several views arrive together and one embeds another. Without the rewrite the
// embed still names a view id from the SOURCE install, which at the destination
// is somebody else's view or nothing at all.

import { cloneLayoutWithMap } from "./layout-clone.js";
import { walkLayoutObjects } from "./layout-walk.js";
import type { View, LayoutObject } from "../types/views.js";

/** Rewrite embed references in place, on the CLONE. */
function rewrite(objects: LayoutObject[], viewIdMap: Map<string, string>, outputIdMap: ReadonlyMap<string, string>): void {
  walkLayoutObjects(objects, (o) => {
    // An embedded screen that came in the same file points at the copy made here. One that
    // did not keeps its id: it may name a screen of this server.
    if (o.config.type === "screen-embed") {
      o.config = { ...o.config, outputId: outputIdMap.get(o.config.outputId ?? "") ?? o.config.outputId };
    }
    const c = o.config as unknown as Record<string, unknown>;
    for (const key of ["viewId", "sourceViewId"] as const) {
      const cur = c[key];
      // Only what came in the bundle. A reference to a view that is not here may
      // resolve locally, and rewriting it would break a working link.
      if (typeof cur === "string" && viewIdMap.has(cur)) c[key] = viewIdMap.get(cur);
    }
  });
}

export function remapBundle(
  views: readonly View[],
  newViewId: () => string,
  outputIdMap: ReadonlyMap<string, string> = new Map(),
): { views: View[]; viewIdMap: Map<string, string>; objectIdMap: Map<string, string> } {
  const viewIdMap = new Map<string, string>();
  for (const v of views) viewIdMap.set(v.id, newViewId());

  const objectIdMap = new Map<string, string>();
  const out = views.map((v) => {
    if (!v.layout) return { ...v, id: viewIdMap.get(v.id) as string };
    // cloneLayoutWithMap deep-clones, so the rewrite below cannot reach the
    // caller's bundle — import may be retried, and a walk that edited its own
    // input would leave the second attempt working on rewritten data.
    const { layout, idMap } = cloneLayoutWithMap(v.layout);
    for (const [from, to] of idMap) objectIdMap.set(from, to);
    rewrite(layout.objects, viewIdMap, outputIdMap);
    return { ...v, id: viewIdMap.get(v.id) as string, layout };
  });

  return { views: out, viewIdMap, objectIdMap };
}

/** `views` with each Video widget pointed at what `map` gives for its feed; a feed the map
 *  does not name is left as it is. Copies, never the views handed in. */
export function rewriteFeedIds(views: readonly View[], map: ReadonlyMap<string, string>): View[] {
  return views.map((v) => {
    if (!v.layout) return v;
    const layout = structuredClone(v.layout);
    walkLayoutObjects(layout.objects, (o) => {
      if (o.config.type === "video") o.config = { ...o.config, feedId: map.get(o.config.feedId ?? "") ?? o.config.feedId };
    });
    return { ...v, layout };
  });
}
