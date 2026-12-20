// sameFingerprint: the one comparison reconcile uses to decide a button did not
// change, so no patch is written. Null `movedFrom` means "never moved".

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sameFingerprint, type ButtonFingerprint } from "./companion-fingerprint.js";

const base: ButtonFingerprint = {
  page: 1,
  row: 0,
  col: 2,
  pageId: "abc",
  label: "Projectors ON",
  actionIds: ["a", "b"],
  status: "in-place",
  lastSeenAt: null,
  movedFrom: null,
};

describe("sameFingerprint and movedFrom", () => {
  test("two buttons that never moved are the same", () => {
    assert.equal(sameFingerprint(base, { ...base }), true);
  });

  test("a button that moved is not the same as one that never did, either way round", () => {
    const moved = { ...base, movedFrom: { page: 1, row: 0, col: 1 } };
    assert.equal(sameFingerprint(base, moved), false);
    assert.equal(sameFingerprint(moved, base), false);
  });

  test("two moves compare by where from", () => {
    const at = (col: number) => ({ ...base, movedFrom: { page: 1, row: 0, col } });
    assert.equal(sameFingerprint(at(1), at(1)), true);
    assert.equal(sameFingerprint(at(1), at(3)), false);
  });
});
