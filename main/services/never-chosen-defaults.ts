// Drop the styling nobody chose off existing objects.
//
// Runs ONCE per install (a flag in settings, see stage-controller), because the file
// cannot say who wrote a value. It changes only the exact strings the registry wrote;
// a background an operator picked is left alone.
//
// Pass 1: translucent card grounds become the blend of themselves over kiosk black
// (so a card occludes), and the legacy #191919 card becomes #141414 with CARD_HAIRLINE.
// Pass 2, with its own flag: every 8% hairline moves to CARD_HAIRLINE (migrateCardHairline).

import { CARD_HAIRLINE, opaqueGroundFor } from "../types/readout-types.js";
import type { LayoutObject, View } from "../types/views.js";
import { mapLayoutObjects, walkLayoutObjects } from "./layout-walk.js";

/**
 * The card the registry used to write, and the one it writes now.
 *
 * Matched as a PAIR: an object has to be wearing both the old ground and the old
 * hairline to be one of these. A #191919 somebody chose themselves, on anything
 * else, is not touched.
 */
const LEGACY_CARD = { background: "#191919", borderColor: "rgba(255,255,255,0.10)" } as const;
const CURRENT_CARD = { background: "#141414", borderColor: CARD_HAIRLINE } as const;

function isLegacyCard(style: LayoutObject["style"]): boolean {
  return (
    (style?.background ?? "").replace(/\s+/g, "").toLowerCase() === LEGACY_CARD.background &&
    (style?.borderColor ?? "").replace(/\s+/g, "").toLowerCase() === LEGACY_CARD.borderColor
  );
}

/**
 * One object with the style `transformStyle` gives it. `null` means "leave this
 * object's style alone", and then the object comes back as itself.
 */
function restyled(
  o: LayoutObject,
  transformStyle: (style: LayoutObject["style"]) => LayoutObject["style"] | null,
): LayoutObject {
  const style = transformStyle(o.style);
  return style == null ? o : { ...o, style };
}

/** Strip every never-chosen default from one object. */
function cleanObject(o: LayoutObject): LayoutObject {
  return restyled(o, (style) => {
    const opaque = opaqueGroundFor(style?.background);
    const oldCard = isLegacyCard(style);
    if (!opaque && !oldCard) return null;
    const next = { ...style };
    if (opaque) next.background = opaque;
    if (oldCard) {
      next.background = CURRENT_CARD.background;
      next.borderColor = CURRENT_CARD.borderColor;
    }
    return next;
  });
}

/**
 * Run an object-level migration over every object of every view, nested ones
 * included. Returns `views` by reference when nothing changed, so a migrated load skips the write.
 */
export function migrateViews(
  views: readonly View[],
  transformObject: (o: LayoutObject, view: View) => LayoutObject,
): View[] {
  let changed = false;
  const out = views.map((v) => {
    const objects = v.layout?.objects;
    if (!objects?.length) return v;
    const transformed = mapLayoutObjects(objects, (o) => transformObject(o, v));
    if (transformed === objects) return v;
    changed = true;
    return { ...v, layout: { ...v.layout!, objects: transformed } };
  });
  return changed ? out : (views as View[]);
}

/** How many objects in a view tree match `matches` — for a load-time log line,
 *  so an operator whose layouts moved can find out why rather than guessing.
 *  Counts an object ONCE however many of its defaults are being replaced. */
function countMatching(views: readonly View[], matches: (style: LayoutObject["style"]) => boolean): number {
  let n = 0;
  for (const v of views) walkLayoutObjects(v.layout?.objects ?? [], (o) => { if (matches(o.style)) n++; });
  return n;
}

export function migrateNeverChosenDefaults(views: readonly View[]): View[] {
  return migrateViews(views, cleanObject);
}

export function countNeverChosen(views: readonly View[]): number {
  return countMatching(views, (style) => Boolean(opaqueGroundFor(style?.background) || isLegacyCard(style)));
}

/** The hairline the registry, the templates and the first pass above wrote
 *  before every card border became CARD_HAIRLINE. */
const FAINT_HAIRLINE = "rgba(255,255,255,0.08)";

function hasFaintHairline(style: LayoutObject["style"]): boolean {
  return (style?.borderColor ?? "").replace(/\s+/g, "").toLowerCase() === FAINT_HAIRLINE;
}

/**
 * Give every object wearing the old 8% hairline the card border new widgets
 * get, on any ground. Runs once, like the pass above, and for the same reason:
 * after it has run, an 8% border is one the operator picked.
 */
export function migrateCardHairline(views: readonly View[]): View[] {
  return migrateViews(views, (o) =>
    restyled(o, (style) => (hasFaintHairline(style) ? { ...style, borderColor: CARD_HAIRLINE } : null)),
  );
}

/** How many objects migrateCardHairline would change, for its log line. */
export function countFaintHairlines(views: readonly View[]): number {
  return countMatching(views, hasFaintHairline);
}
