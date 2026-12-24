// The words a merge stopped part-way says, shared by the server's reply and the
// History page's notice: the confirmed sentences, exactly, for each case.

import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeStoppedSentence } from "./merge-stopped-words.js";

test("some kinds moved and a retry is clean", () => {
  assert.equal(
    mergeStoppedSentence("A", "T", { moved: ["spl", "attendance"], inBoth: [], notMoved: ["events", "baptism"] }),
    'The merge of "A" into "T" stopped part-way. Moved to "T": the sound levels and the attendance counts. Not moved yet: the item timings and the baptism timings. Press Merge again to finish it.',
  );
});

test("every kind moved and only the folder is left", () => {
  assert.equal(
    mergeStoppedSentence("A", "T", { moved: ["spl", "attendance", "events", "baptism"], inBoth: [], notMoved: [] }),
    'The merge of "A" into "T" stopped before it finished: everything recorded had moved to "T". Press Merge again to finish it.',
  );
});

test("a kind in both folders, with and without kinds moved before it", () => {
  assert.equal(
    mergeStoppedSentence("A", "T", { moved: ["spl", "attendance"], inBoth: ["events"], notMoved: ["baptism"] }),
    'The merge of "A" into "T" stopped part-way. Moved to "T": the sound levels and the attendance counts. In both: the item timings. Not moved yet: the baptism timings. Pressing Merge again finishes it but counts some or all of the item timings twice.',
  );
  assert.equal(
    mergeStoppedSentence("A", "T", { moved: [], inBoth: ["spl"], notMoved: ["attendance", "events", "baptism"] }),
    'The merge of "A" into "T" stopped part-way. In both: the sound levels. Not moved yet: the attendance counts, the item timings and the baptism timings. Pressing Merge again finishes it but counts some or all of the sound levels twice.',
  );
});

test("a kind it does not know gives no sentence rather than one with a hole", () => {
  assert.equal(mergeStoppedSentence("A", "T", { moved: ["spl", "video"], inBoth: [], notMoved: [] }), null);
});
