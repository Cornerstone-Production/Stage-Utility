import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { TeamMemberDTO } from "../types/stage.js";
import { matchRoster } from "./automation-roster-match.js";

const m = (name: string, notes: string | null, teamPositionName = "Vocals"): TeamMemberDTO => ({
  id: name, name, personId: name, photoUrl: null,
  teamPositionName, teamName: "Band", status: "C", notes,
});

const opts = { marker: "TB", position: "Vocals" };

describe("matchRoster", () => {
  it("matches the one person whose note carries the marker", () => {
    const r = matchRoster([m("A", "1"), m("B", "4 TB"), m("C", "2")], opts);
    assert.ok(r.ok);
    assert.equal(r.slot, 4);
    assert.equal(r.member.name, "B");
  });

  it("is case-insensitive and tolerates where the marker sits", () => {
    for (const note of ["4 tb", "tb 4", "4 - TB", "4TB", "TB, 4"]) {
      const r = matchRoster([m("B", note)], opts);
      assert.ok(r.ok, `should match ${JSON.stringify(note)}`);
      assert.equal(r.slot, 4, `slot from ${JSON.stringify(note)}`);
    }
  });

  it("does not treat TBD as the TB marker", () => {
    // "TBD" in a note is a scheduling comment, not talkback. Whole-word matching.
    assert.equal(matchRoster([m("B", "4 TBD")], opts).ok, false);
    assert.equal(matchRoster([m("B", "4 - to be decided")], opts).ok, false);
  });

  it("reads the slot from the note without the marker's own digits", () => {
    // The slot was the first number anywhere in the note, the marker's digits
    // included: "IEM2 4" read as slot 2, which is the marker, not the slot.
    const iem = matchRoster([m("A", "IEM2 4")], { marker: "IEM2" });
    assert.ok(iem.ok);
    assert.equal(iem.slot, 4);
    const m1 = matchRoster([m("A", "M1 7")], { marker: "M1" });
    assert.ok(m1.ok);
    assert.equal(m1.slot, 7);
    const after = matchRoster([m("A", "7 M1")], { marker: "M1" });
    assert.ok(after.ok);
    assert.equal(after.slot, 7);
    // Every whole-word occurrence is blanked, not just the first.
    const twice = matchRoster([m("A", "M1 M1 7")], { marker: "M1" });
    assert.ok(twice.ok);
    assert.equal(twice.slot, 7);
  });

  it("does not find a marker with digits inside a longer number", () => {
    // "M1" is not in "M10", and "IEM2" is not in "IEM24": reading them as the
    // marker gave slot 0 and slot 4 for people who are not marked at all.
    assert.equal(matchRoster([m("A", "M10 3")], { marker: "M1" }).ok, false);
    assert.equal(matchRoster([m("A", "IEM24")], { marker: "IEM2" }).ok, false);
    // A digit may still abut the other side of a marker that ends in one.
    const r = matchRoster([m("A", "4 M1")], { marker: "M1" });
    assert.ok(r.ok);
    assert.equal(r.slot, 4);
    // And a marker that starts with a digit is not found after one.
    assert.equal(matchRoster([m("A", "12ND 4")], { marker: "2ND" }).ok, false);
  });

  it("refuses a note whose only number is the marker's own", () => {
    const r = matchRoster([m("A", "IEM2")], { marker: "IEM2" });
    assert.equal(r.ok, false);
  });

  it("reads 10 as ten, not as one", () => {
    // The prefix ambiguity slot-resolver still has: "1".startsWith matches "10".
    const r = matchRoster([m("B", "10 TB")], opts);
    assert.ok(r.ok);
    assert.equal(r.slot, 10);
  });

  it("refuses when two people carry the marker", () => {
    const r = matchRoster([m("A", "1 TB"), m("B", "4 TB")], opts);
    assert.equal(r.ok, false);
    assert.match((r as { ok: false; reason: string }).reason, /A, B/);
  });

  it("refuses when nobody carries it", () => {
    assert.equal(matchRoster([m("A", "1"), m("B", "2")], opts).ok, false);
  });

  it("refuses when the marked note has no number", () => {
    const r = matchRoster([m("B", "TB")], opts);
    assert.equal(r.ok, false);
    assert.match((r as { ok: false; reason: string }).reason, /no number/i);
  });

  it("applies the position filter, and skips it when blank", () => {
    const roster = [m("B", "4 TB", "Guitar")];
    assert.equal(matchRoster(roster, { marker: "TB", position: "Vocals" }).ok, false);
    assert.ok(matchRoster(roster, { marker: "TB", position: "" }).ok);
    assert.ok(matchRoster(roster, { marker: "TB" }).ok);
  });

  it("ignores people with no notes rather than throwing", () => {
    assert.equal(matchRoster([m("A", null), m("B", "   ")], opts).ok, false);
  });

  it("refuses without a marker rather than matching everyone", () => {
    const r = matchRoster([m("A", "1"), m("B", "2")], { marker: "" });
    assert.equal(r.ok, false);
  });

  it("survives a malformed roster", () => {
    assert.equal(matchRoster(undefined as never, opts).ok, false);
    assert.equal(matchRoster([null as never], opts).ok, false);
  });

  it("treats a marker with regex characters literally", () => {
    // An operator may type anything here; it must not become a pattern.
    assert.ok(matchRoster([m("B", "4 T.B")], { marker: "T.B" }).ok);
    assert.equal(matchRoster([m("B", "4 TXB")], { marker: "T.B" }).ok, false);
  });
});
