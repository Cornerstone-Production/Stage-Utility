// merge-stopped-words.ts — what a History merge stopped part-way says, in one
// place for both sides: the server names the recordings by key (its reply and
// the log), the History page by the labels it shows for them. No Node import:
// the renderer imports this (@main/services/merge-stopped-words).

import { joinWithAnd } from "./plural.js";

/** Each raw source as the operator knows it. */
export const MERGE_KIND_NAMES: ReadonlyMap<string, string> = new Map([
  ["spl", "the sound levels"],
  ["attendance", "the attendance counts"],
  ["events", "the item timings"],
  ["baptism", "the baptism timings"],
]);

/** Where each kind of raw sample is after a merge stopped part-way (mergeInto). */
export interface MergeStoppedKinds {
  moved: readonly string[];
  inBoth: readonly string[];
  notMoved: readonly string[];
}

/**
 * What a merge of `from` into `into` that stopped part-way says about where
 * each kind is and what pressing Merge again does, without its cause. Null
 * when a list names a kind this does not know: the caller says something else
 * rather than a sentence with a hole in it.
 */
export function mergeStoppedSentence(from: string, into: string, { moved, inBoth, notMoved }: MergeStoppedKinds): string | null {
  const all = [...moved, ...inBoth, ...notMoved];
  if (all.some((kind) => !MERGE_KIND_NAMES.has(kind))) return null;
  const names = (kinds: readonly string[]) => joinWithAnd(kinds.map((kind) => MERGE_KIND_NAMES.get(kind)!));
  if (inBoth.length === 0 && notMoved.length === 0) {
    return `The merge of "${from}" into "${into}" stopped before it finished: everything recorded had moved to "${into}". Press Merge again to finish it.`;
  }
  return [
    `The merge of "${from}" into "${into}" stopped part-way.`,
    moved.length > 0 && `Moved to "${into}": ${names(moved)}.`,
    inBoth.length > 0 && `In both: ${names(inBoth)}.`,
    notMoved.length > 0 && `Not moved yet: ${names(notMoved)}.`,
    inBoth.length > 0 ? `Pressing Merge again finishes it but counts some or all of ${names(inBoth)} twice.` : "Press Merge again to finish it.",
  ]
    .filter(Boolean)
    .join(" ");
}
