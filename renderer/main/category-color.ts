// Color for a ServiceCue note category, when a layout tints rows by category rather
// than by PCO's item colors.
//
// A fixed keyword table with no configuration. PCO has no color for a note category —
// `ItemNote` carries only category_name / content / created_at / updated_at, and
// `ItemNoteCategory` only name / sequence / frequently_used — so any category color is
// invented here either way. A default that needs no setup beats a picker that has to be
// filled in per category before the feature does anything.
//
// The unmatched case is the known weakness: a category named "Hospitality" gets neutral
// gray. Acceptable, because the categories that matter on a stage rundown — audio,
// lighting, video, band, stage — all match.

/** Used when a category name matches no keyword. */
export const NEUTRAL_CATEGORY_COLOUR = "#8b8d98";

// Audio before video: "pro" in the video rule is a bare substring, so "Pro Audio" matched it first.
const RULES: ReadonlyArray<readonly [string[], string]> = [
  [["light"], "#ffb224"],
  [["audio", "sound", "foh"], "#0091ff"],
  [["video", "graphic", "pro", "screen"], "#46a758"],
  [["vocal", "band", "music", "md", "key", "drum"], "#12a594"],
  [["stage", "cam", "director"], "#e5484d"],
];

/** Color for a note category. Matching is case-insensitive and by substring, so
 *  "MD + Playback Tech" and "FOH" both land. */
export function categoryColor(name: string): string {
  const d = name.trim().toLowerCase();
  return RULES.find(([keys]) => keys.some((k) => d.includes(k)))?.[1] ?? NEUTRAL_CATEGORY_COLOUR;
}
