// The two ways to go through a layout's object tree, shared by the server and
// the renderer. Containers nest arbitrarily deep, so anything that reads or
// rewrites "every object" goes through here rather than carrying its own
// recursion, where a container's children are one forgotten line from missing.
//
// Dependency-free on purpose: the renderer imports it as well as the server.

import type { LayoutObject } from "../types/views.js";

/** An entry a walker hands to its callback: an object with a `config` object.
 *  Anything else (a hand-edited or restored file: `null`, or `config: null`)
 *  is no layout object any reader can draw, and a callback reading
 *  `o.config.type` on it made every boot exit. */
function isWalkable(o: unknown): o is LayoutObject {
  if (typeof o !== "object" || o === null) return false;
  const config = (o as { config?: unknown }).config;
  return typeof config === "object" && config !== null;
}

/** Visit every object, parent before children. An entry that is not a layout
 *  object (see isWalkable) is skipped, not visited. */
export function walkLayoutObjects(
  objects: readonly LayoutObject[],
  visit: (o: LayoutObject) => void,
): void {
  for (const o of objects) {
    if (!isWalkable(o)) continue;
    visit(o);
    if (o.children?.length) walkLayoutObjects(o.children, visit);
  }
}

/**
 * Rebuild a tree with `map` applied to every object, parent before children:
 * `map` sees an object, and its answer's children are then mapped in turn.
 *
 * Reference-preserving. An object nothing changed in, below it or at it, comes
 * back as the very same object, and a list nothing changed in as the very same
 * array, so a caller can tell "no change" by identity and skip the write.
 */
export function mapLayoutObjects(
  objects: readonly LayoutObject[],
  map: (o: LayoutObject) => LayoutObject,
): LayoutObject[] {
  let changed = false;
  const out = objects.map((o) => {
    // Not a layout object: kept where it is, unmapped, so a rewrite never drops it.
    if (!isWalkable(o)) return o;
    const self = map(o);
    const kids = self.children?.length ? mapLayoutObjects(self.children, map) : self.children;
    const next = kids === self.children ? self : { ...self, children: kids };
    if (next !== o) changed = true;
    return next;
  });
  // An unchanged list is the caller's own array, handed back. Nothing here
  // mutates it, and callers treat the answer as immutable like the input.
  return changed ? out : (objects as LayoutObject[]);
}

/**
 * Deep-copy an object and its whole subtree, minting every copy's id with
 * `mint()`. It is told nothing of the old id: the renderer's `uid` reads its argument
 * as a prefix, so handing it the old id grows every copy's id by a uuid per generation. `style`, `config` and `children` are copied at every depth, so
 * the copy shares no reference with the source: a duplicated View, template or
 * group whose children kept the source's ids would collide the moment either
 * was edited.
 */
export function cloneWithFreshIds(o: LayoutObject, mint: () => string): LayoutObject {
  // Not a layout object (see isWalkable): copied as it is, with nothing to mint.
  if (!isWalkable(o)) return o;
  return {
    ...o,
    id: mint(),
    style: o.style ? { ...o.style } : undefined,
    config: { ...o.config },
    children: o.children?.map((c) => cloneWithFreshIds(c, mint)),
  };
}
