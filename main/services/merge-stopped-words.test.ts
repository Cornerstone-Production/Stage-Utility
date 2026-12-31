// The words a merge stopped part-way says, shared by the server's reply and the
// History page's notice: the confirmed sentences, exactly, for each case.

import assert from "node:assert/strict";
import { test } from "node:test";

import { alreadyInSentence, mergeStoppedSentence } from "./merge-stopped-words.js";

test("some kinds moved and a retry is clean", () => {
  assert.equal(
    mergeStoppedSentence("A", "T", { moved: ["spl", "attendance"], notMoved: ["events", "baptism"] }),
    'The merge of "A" into "T" stopped part-way. Moved to "T": the sound levels and the attendance counts. Not all moved yet: the item timings and the baptism timings. Press Merge again to finish it.',
  );
});

test("every kind moved and only the folder is left", () => {
  assert.equal(
    mergeStoppedSentence("A", "T", { moved: ["spl", "attendance", "events", "baptism"], notMoved: [] }),
    'The merge of "A" into "T" stopped before it finished: everything recorded had moved to "T". Press Merge again to finish it.',
  );
});

test("no kind had moved whole: it says which are not all moved, and never that none of one moved", () => {
  assert.equal(
    mergeStoppedSentence("A", "T", { moved: [], notMoved: ["spl", "attendance"] }),
    'The merge of "A" into "T" stopped part-way. Not all moved yet: the sound levels and the attendance counts. Press Merge again to finish it.',
  );
});

test("a merge refused as everything of these kinds is in the target already", () => {
  assert.equal(
    alreadyInSentence("A", "T", ["spl", "attendance", "events"]),
    'Every sound reading, attendance count and item timing in "A" is already in "T". An earlier merge may have stopped part-way, or "A" came back from an archive. Nothing was changed; see the log.',
  );
});

test("a kind it does not know gives no sentence rather than one with a hole", () => {
  assert.equal(mergeStoppedSentence("A", "T", { moved: ["spl", "video"], notMoved: [] }), null);
});
