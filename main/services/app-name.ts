// The app's name: Branding's App name, also edited in the sidebar's Customize
// mode. The rule a typed name is held to, on the Branding route both surfaces
// save through; a restore keeps the name its backup holds.

import { UNSAFE_TEXT } from "../types/is-record.js";

/** Longest name. It is drawn on one line in the sidebar, every display's top bar
 *  and the browser tab; past this it is a sentence, not a name. */
export const MAX_APP_NAME = 80;

/** Why a typed name would be refused, or null when it is fine. A restore holds a
 *  name to neither rule: a backup may predate them. */
export function appNameProblem(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed.length > MAX_APP_NAME) return `the app name is longer than ${MAX_APP_NAME} characters`;
  return UNSAFE_TEXT.test(trimmed) ? "the app name must be one line of text" : null;
}
