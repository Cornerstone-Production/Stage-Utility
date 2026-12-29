// What a screen carries in an exported file, and what a file must hold to be one.
//
// Pure: the server builds and checks files with it, and the import review picks what
// comes in with the same functions, so the two cannot count differently.

import { isRotation, isVideoMode } from "../types/output-format.js";
import { isStorableTextSize } from "../types/text-size.js";
import { isVideoQuality } from "../types/video.js";
import { isStringList } from "../types/is-record.js";

/**
 * Why a screen's stored settings are not ones a screen takes, or null. The one rule a
 * config restore and an imported screen are both held to; `what` names the screen.
 */
export function screenOptionProblem(o: Record<string, unknown>, what: string): string | null {
  if (o.viewId !== undefined && o.viewId !== null && typeof o.viewId !== "string") return `${what}'s view must be text or null`;
  for (const f of ["blackout", "locked", "hideTopBar", "allowHls"]) {
    if (o[f] !== undefined && typeof o[f] !== "boolean") return `${what}'s ${f} must be true or false`;
  }
  if (o.groups !== undefined && !isStringList(o.groups)) return `${what}'s message groups must be a list of text`;
  if (o.textSize !== undefined && !isStorableTextSize(o.textSize)) return `${what}'s text size is not one a screen takes`;
  if (o.rotation !== undefined && !isRotation(o.rotation)) return `${what}'s rotation is not one a screen takes`;
  if (o.videoMode !== undefined && !isVideoMode(o.videoMode)) return `${what}'s video mode is not one a screen takes`;
  if (o.videoQuality !== undefined && !isVideoQuality(o.videoQuality)) return `${what}'s video quality is not one a screen takes`;
  return null;
}
