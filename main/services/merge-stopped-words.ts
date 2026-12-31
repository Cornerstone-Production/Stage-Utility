// merge-stopped-words.ts — what a History merge stopped part-way says, in one
// place for both sides: the server names the recordings by key (its reply and
// the log), the History page by the labels it shows for them. No Node import:
// the renderer imports this (@main/services/merge-stopped-words).

import { joinWithAnd } from "./plural.js";

/** Each raw source as the operator knows it: all of it, and one row. */
const MERGE_KINDS: ReadonlyMap<string, { all: string; one: string }> = new Map([
  ["spl", { all: "the sound levels", one: "sound reading" }],
  ["attendance", { all: "the attendance counts", one: "attendance count" }],
  ["events", { all: "the item timings", one: "item timing" }],
  ["baptism", { all: "the baptism timings", one: "baptism timing" }],
]);

/** Why a merge of `from` into `into` is refused when every row of these kinds is in `into` already. */
export function alreadyInSentence(from: string, into: string, kinds: readonly string[]): string {
  return (
    `Every ${joinWithAnd(kinds.map((kind) => MERGE_KINDS.get(kind)?.one ?? kind))} in "${from}" is already in "${into}". ` +
    `An earlier merge may have stopped part-way, or "${from}" came back from an archive. Nothing was changed; see the log.`
  );
}

/**
 * What a merge of `from` into `into` that stopped part-way says about where each
 * kind is, without its cause. `moved` is each kind whose last file that run moved: a
 * run after an earlier stop does not know what that one had. A kind in `notMoved` has
 * a file left, and may have most of its rows in `into`. Null when a list names a
 * kind this does not know: the caller says something else rather than a sentence
 * with a hole in it.
 */
export function mergeStoppedSentence(from: string, into: string, { moved, notMoved }: { moved: readonly string[]; notMoved: readonly string[] }): string | null {
  if ([...moved, ...notMoved].some((kind) => !MERGE_KINDS.has(kind))) return null;
  const names = (kinds: readonly string[]) => joinWithAnd(kinds.map((kind) => MERGE_KINDS.get(kind)!.all));
  if (notMoved.length === 0) {
    return `The merge of "${from}" into "${into}" stopped before it finished: everything recorded had moved to "${into}". Press Merge again to finish it.`;
  }
  return (
    `The merge of "${from}" into "${into}" stopped part-way. ` +
    (moved.length > 0 ? `Moved to "${into}": ${names(moved)}. ` : "") +
    `Not all moved yet: ${names(notMoved)}. Press Merge again to finish it.`
  );
}
