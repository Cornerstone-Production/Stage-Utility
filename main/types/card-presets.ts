// card-presets.ts — the look of a card: one hairline, one radius, and the five
// accents. Under main/types because the server's never-chosen-defaults migration is
// held to these exact values by its tests, and main may not import the renderer; the
// renderer imports it as @main/types/card-presets.

import { CARD_HAIRLINE } from "./readout-types.js";
import type { LayoutStyle } from "./views.js";

/**
 * One hairline, one radius, for every widget that wears a card.
 *
 * These were written out per preset and had drifted: Glass and the neutral card
 * carried 8% white, Solid carried NO border, and Outline was half again as
 * thick. Three widgets side by side on a wall therefore had three different
 * edges, which is what "the greys look different" was.
 *
 * WIDTH IS A FRACTION OF THE CANVAS HEIGHT, as every length in a layout is. On
 * the 1080-tall design canvas this resolves to exactly 1px, which is what a
 * hairline means; a layout drawn at another size scales it with everything else
 * rather than going spindly against type that grew.
 */
export const HAIRLINE_COLOR = CARD_HAIRLINE;
export const HAIRLINE = 1 / 1080;
export const CARD_RADIUS = 0.0148;

type CardAccent = "neutral" | "green" | "red" | "amber" | "flat";

/**
 * One-click card accents. Also used by the inspector's style-preset picker.
 *
 * The grounds are OPAQUE, and each is the exact blend of the translucent value
 * it replaces over the kiosk black — so a card looks the same as it always did
 * on a bare canvas, and now actually covers what is behind it.
 *
 * The translucent versions made layering unreadable. A card at 4% white does not
 * occlude: put a status widget over a transcript and the transcript reads
 * straight through it, which looks exactly like the widget being drawn
 * underneath. Paint order was verified correct while this was happening — the
 * card was on top and 96% see-through.
 *
 * Deliberately not a blur or a lower alpha: a widget is a card, and a card that
 * you can read the page through is a tint. An operator who wants the canvas to
 * show through still has Fill and Opacity in the inspector.
 */
export const CARD_PRESETS: Record<CardAccent, LayoutStyle> = {
  // #141414, and the shared hairline. This is the "black" a card can actually be.
  //
  // Pure black was tried and is wrong here, measured: the stage canvas grounds at
  // #0a0a0a, so a #000000 card is DARKER than the surface it sits on. It stops
  // reading as a card and starts reading as a hole cut in the canvas -- an editor
  // full of them looks blank. #141414 is two steps up from the canvas, which is
  // what makes it a surface rather than an absence, and it is what the presets
  // have always used.
  //
  // A TINTED card keeps its own coloured edge -- that is an accent the operator
  // asked for, not a default.
  neutral: { background: "#141414", borderColor: HAIRLINE_COLOR, borderWidth: HAIRLINE, cornerRadius: CARD_RADIUS },
  green: { background: "#0d1a15", borderColor: "rgba(45,212,150,0.13)", borderWidth: HAIRLINE, cornerRadius: CARD_RADIUS },
  red: { background: "#201011", borderColor: "rgba(229,72,77,0.25)", borderWidth: HAIRLINE, cornerRadius: CARD_RADIUS },
  amber: { background: "#1e190e", borderColor: "rgba(255,197,61,0.20)", borderWidth: HAIRLINE, cornerRadius: CARD_RADIUS },
  flat: { background: null, borderColor: null, borderWidth: 0, cornerRadius: 0 },
};
