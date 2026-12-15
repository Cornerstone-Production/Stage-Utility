// The two ways to go through a layout's object tree, shared by the server and
// the renderer. Containers nest arbitrarily deep, so anything that reads or
// rewrites "every object" goes through here rather than carrying its own
// recursion, where a container's children are one forgotten line from missing.
//
// Dependency-free on purpose: the renderer imports it as well as the server.

import type { LayoutObject } from "../types/views.js";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** An entry a walker hands to its callback, and the one shape a route takes
 *  (isLayoutBody): a record with a `config` record. Anything else (a
 *  hand-edited or restored file: `null`, `config: null`, `config: []`) is no
 *  layout object any reader can draw, and a callback reading `o.config.type`
 *  on it made every boot exit. */
export function isWalkable(o: unknown): o is LayoutObject {
  return isRecord(o) && isRecord(o.config);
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

/**
 * The objects a reader can draw, at every depth: an entry that is not a layout
 * object (see isWalkable) is left out, and a `children` that is not a list read
 * as none. Reference-preserving, like mapLayoutObjects: a tree with nothing to
 * leave out comes back as the very same array. The stored file is not changed;
 * see keepUnreadableObjects for the way back.
 */
export function readableObjects(objects: readonly LayoutObject[]): LayoutObject[] {
  let changed = false;
  const out: LayoutObject[] = [];
  for (const o of objects) {
    if (!isWalkable(o)) {
      changed = true;
      continue;
    }
    const kids: unknown = o.children;
    const next = Array.isArray(kids) ? (kids.length ? readableObjects(kids) : kids) : undefined;
    if (next === kids) out.push(o);
    else {
      changed = true;
      out.push({ ...o, children: next });
    }
  }
  return changed ? out : (objects as LayoutObject[]);
}

const NO_CHILDREN: LayoutObject[] = [];

/**
 * `next` with the `stored` tree's entries that are not layout objects put back:
 * at the top level after the rest, and in each container `next` still has (by
 * id) after its children. A save sends what readableObjects let the editor see,
 * which is no decision to delete what it never showed; a container the save
 * removed takes its unreadable children with it. Reference-preserving.
 */
export function keepUnreadableObjects(stored: unknown, next: LayoutObject[]): LayoutObject[] {
  if (!Array.isArray(stored)) return next;
  const lost = stored.filter((o) => !isWalkable(o)) as LayoutObject[];
  const containers = new Map<string, unknown>();
  for (const o of stored) if (isWalkable(o) && Array.isArray(o.children)) containers.set(o.id, o.children);
  let changed = lost.length > 0;
  const out = next.map((o) => {
    if (!isWalkable(o) || !containers.has(o.id)) return o;
    const own = o.children ?? NO_CHILDREN;
    const kids = keepUnreadableObjects(containers.get(o.id), own);
    if (kids === own) return o;
    changed = true;
    return { ...o, children: kids };
  });
  return changed ? [...out, ...lost] : next;
}
