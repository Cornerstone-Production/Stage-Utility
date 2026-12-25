// Importing a data archive used to destroy the operator's own baptism history.
//
// The import looped over addSession, and every call re-applied the live cap of
// 100 — so bringing 45 sessions back onto a box already holding 80 pushed 25 of
// its own past the cap and deleted them from disk. The API reported only what it
// had added, so nothing ever said the rest were gone. importArchive documents
// itself as "merges and never overwrites"; the cap on the callee defeated it.

import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";

import type { BaptismSession } from "../types/stage.js";
import { captureLog, dropSessions } from "./baptism-save-harness.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { baptismSession } from "./fixtures/history-records.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-baptism-store-", { home: true });

const { baptismStore, MAX_SESSIONS } = await import("./baptism-store.js");

const session = (n: number): BaptismSession =>
  baptismSession({ id: `bap-${n}`, startedAt: new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString() });

describe("baptism sessions", () => {
  beforeEach(async () => {
    await baptismStore.addSessions([]); // ensure the store is loaded
    await dropSessions(baptismStore, null);
  });

  it("a live append does not truncate a restored history", async () => {
    // The fix that mattered. Importing worked, and then the very next baptism
    // sliced the list back to the old cap of 100 and destroyed 139 of the
    // restored sessions for good — a ceiling small enough to reach in normal use
    // is a data-loss mechanism wearing a cap's clothing.
    await baptismStore.addSessions(Array.from({ length: 240 }, (_, i) => session(i)));
    assert.equal((await baptismStore.listSessions()).length, 240);

    await baptismStore.addSession(session(9999));
    assert.equal(
      (await baptismStore.listSessions()).length,
      241,
      "a single live baptism truncated the restored history",
    );
  });

  it("a restore is never capped, even long past MAX_SESSIONS", async () => {
    // The bug this branch fixes: addSessions ended in `.slice(0, MAX_SESSIONS)`,
    // contradicting its own doc comment ("without a cap") — a restore is the
    // one write an operator would never forgive being silently trimmed.
    await baptismStore.addSessions(Array.from({ length: 2100 }, (_, i) => session(10_000 + i)));
    const n = (await baptismStore.listSessions()).length;
    assert.equal(n, 2100, `a restore evicted sessions instead of keeping every one of them (got ${n})`);
  });

  it("a restore into a store already near the cap keeps every session, old and new", async () => {
    const existing = Array.from({ length: MAX_SESSIONS - 10 }, (_, i) => session(20_000 + i));
    await baptismStore.addSessions(existing);
    assert.equal((await baptismStore.listSessions()).length, MAX_SESSIONS - 10, "precondition: near the cap");

    const incoming = Array.from({ length: 50 }, (_, i) => session(90_000 + i)); // crosses the cap by 40
    const added = await baptismStore.addSessions(incoming);
    const after = await baptismStore.listSessions();

    assert.equal(added, 50);
    assert.equal(
      after.length,
      MAX_SESSIONS + 40,
      "a restore that crossed the cap evicted the excess instead of keeping it",
    );
    for (const s of existing) {
      assert.ok(after.some((a) => a.id === s.id), `lost an existing session (${s.id}) once the cap was crossed`);
    }
    for (const s of incoming) {
      assert.ok(after.some((a) => a.id === s.id), `lost a restored session (${s.id})`);
    }
  });

  it("a live append at the cap evicts exactly one session, and logs it", async () => {
    await baptismStore.addSessions(Array.from({ length: MAX_SESSIONS }, (_, i) => session(30_000 + i)));
    assert.equal((await baptismStore.listSessions()).length, MAX_SESSIONS, "precondition: exactly at the cap");

    const cap = captureLog("[baptism] a live append evicted");
    try {
      await baptismStore.addSession(session(39_999));
    } finally {
      cap.release();
    }

    const after = await baptismStore.listSessions();
    assert.equal(after.length, MAX_SESSIONS, "an append at the cap must still hold growth at MAX_SESSIONS");
    assert.ok(after.some((s) => s.id === "bap-39999"), "the new session must be in the store");
    assert.deepEqual(cap.lines, ["[baptism] a live append evicted 1 session(s) to stay at the cap"]);
  });

  it("a live append after an over-cap restore evicts one session, not the whole excess", async () => {
    // The failure this whole fix exists to prevent: a restore that legitimately
    // left the store over the cap must not have its excess mass-deleted by the
    // very next live Finish.
    const over = MAX_SESSIONS + 50;
    await baptismStore.addSessions(Array.from({ length: over }, (_, i) => session(40_000 + i)));
    assert.equal((await baptismStore.listSessions()).length, over, "precondition: over the cap after a restore");

    await baptismStore.addSession(session(49_999));

    const after = await baptismStore.listSessions();
    // One evicted, one added — the over-cap size holds, rather than being
    // sliced straight down to MAX_SESSIONS.
    assert.equal(
      after.length,
      over,
      `a single live append evicted more than one session from an over-cap store (now ${after.length}, was ${over})`,
    );
    assert.ok(after.some((s) => s.id === "bap-49999"), "the new session must be in the store");
  });

  it("does NOT evict existing sessions on a restore", async () => {
    // 80 of the operator's own, then a 45-session archive on top.
    for (let i = 0; i < 80; i++) await baptismStore.addSession(session(i));
    const incoming = Array.from({ length: 45 }, (_, i) => session(500 + i));

    const added = await baptismStore.addSessions(incoming);
    const after = await baptismStore.listSessions();

    assert.equal(added, 45);
    assert.equal(after.length, 125, "the operator's own sessions must survive the import");
    for (let i = 0; i < 80; i++) {
      assert.ok(after.some((s) => s.id === `bap-${i}`), `lost the operator's own session bap-${i}`);
    }
  });

  it("is idempotent — re-importing the same archive adds nothing", async () => {
    const incoming = Array.from({ length: 5 }, (_, i) => session(900 + i));
    assert.equal(await baptismStore.addSessions(incoming), 5);
    assert.equal(await baptismStore.addSessions(incoming), 0);
    assert.equal((await baptismStore.listSessions()).length, 5);
  });

  it("keeps the list newest-first after a merge", async () => {
    await baptismStore.addSessions([session(10), session(1), session(5)]);
    const ids = (await baptismStore.listSessions()).map((s) => s.id);
    assert.deepEqual(ids, ["bap-10", "bap-5", "bap-1"]);
  });
});

describe("addSession is idempotent by id", () => {
  beforeEach(async () => {
    await baptismStore.addSessions([]); // ensure the store is loaded
    await dropSessions(baptismStore, null);
  });

  it("replaces a session carrying an id already stored", async () => {
    // finish -> undo -> finish re-finalizes the SAME session: `id` is derived
    // from sessionStartedAt, which undo does not change. Prepending a second
    // row makes linkBaptisms count that service's people twice in History.
    // id 777777 falls outside every range the other describes in this file use,
    // so this test does not depend on running after (or before) them.
    const first = { ...session(777_777), people: [{ testimonyMs: 1000, baptizeMs: 500 }] } as BaptismSession;
    const corrected = { ...session(777_777), people: [{ testimonyMs: 9000, baptizeMs: 500 }] } as BaptismSession;

    await baptismStore.addSession(first);
    await baptismStore.addSession(corrected);

    const all = await baptismStore.listSessions();
    const mine = all.filter((s) => s.id === first.id);
    assert.equal(mine.length, 1, "the re-finished session must replace, not duplicate");
    assert.equal(mine[0].people[0].testimonyMs, 9000, "the later write wins");
  });
});

describe("mergeRebuilt refuses two sessions sharing one id", () => {
  it("throws rather than silently keeping the last of a duplicate pair", async () => {
    const a = { ...session(600), people: [{ testimonyMs: 1, baptizeMs: 1 }] };
    const b = { ...session(600), people: [{ testimonyMs: 2, baptizeMs: 2 }] }; // same id, different content
    await assert.rejects(
      () => baptismStore.mergeRebuilt([a, b]),
      /sharing id/,
      "two sessions with the same id must be refused, not silently collapsed by a Map",
    );
  });
});

/** Reach into the store's own internals to spy on the underlying write — the
 *  same technique history-rebuild-route.test.ts uses on other stores'
 *  `upsert`. `private` is compile-time only; this proves the claim in
 *  mergeRebuilt's own doc comment rather than trusting it. */
function spyOnWrite(): { calls: () => number; restore: () => void } {
  const internals = (baptismStore as unknown as { store: { writeRaw: (data: unknown) => Promise<void> } }).store;
  const original = internals.writeRaw.bind(internals);
  let calls = 0;
  internals.writeRaw = async (data: unknown) => {
    calls += 1;
    return original(data);
  };
  return { calls: () => calls, restore: () => { internals.writeRaw = original; } };
}

describe("mergeRebuilt — 'no write at all' for an intact session, guarded not just claimed", () => {
  it("does not touch the underlying write when the session already matches exactly", async () => {
    const s = { ...session(700), people: [{ testimonyMs: 5, baptizeMs: 5 }] };
    await baptismStore.addSession(s);
    const spy = spyOnWrite();
    try {
      await baptismStore.mergeRebuilt([{ ...s }]); // a new object, identical content
      assert.equal(spy.calls(), 0, "an already-intact session must not reach the underlying write");
    } finally {
      spy.restore();
    }
  });

  it("does write when the session's content genuinely changed", async () => {
    const s = { ...session(701), people: [{ testimonyMs: 5, baptizeMs: 5 }] };
    await baptismStore.addSession(s);
    const spy = spyOnWrite();
    try {
      await baptismStore.mergeRebuilt([{ ...s, people: [{ testimonyMs: 99, baptizeMs: 99 }] }]);
      assert.equal(spy.calls(), 1, "a real change must still reach the underlying write");
    } finally {
      spy.restore();
    }
  });
});

// Unlike addSession/addSessions, mergeRebuilt must NEVER evict an existing
// session to make room for a rebuild — an existing session used to
// be exactly as likely to fall off the cap as anything else, sorted
// newest-first and sliced. A rebuild's job is to reconstruct data the
// operator already has, not delete some of it to fit the rest in.
describe("mergeRebuilt never evicts, even at the cap", () => {
  it("adds only what fits, applies every update, and evicts nothing", async () => {
    const keptId = "bap-cap-unit-kept";
    const updateId = "bap-cap-unit-update";
    const kept = { id: keptId, startedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(), finishedAt: null, people: [] } as unknown as BaptismSession;
    const toUpdate = {
      id: updateId,
      startedAt: new Date(Date.UTC(2026, 0, 2)).toISOString(),
      finishedAt: "2026-01-02T00:00:00.000Z",
      people: [{ testimonyMs: 1, baptizeMs: 1 }],
    } as unknown as BaptismSession;
    await baptismStore.addSession(kept);
    await baptismStore.addSession(toUpdate);

    // Fill every remaining slot — whatever this file's earlier tests left
    // behind — so the store sits exactly at the cap regardless of run order.
    const before = await baptismStore.listSessions();
    const filler = Array.from({ length: Math.max(0, MAX_SESSIONS - before.length) }, (_, i) => session(40_000 + i));
    if (filler.length > 0) await baptismStore.addSessions(filler);
    assert.equal((await baptismStore.listSessions()).length, MAX_SESSIONS, "precondition: the store is at the cap");

    const updatedVersion = { ...toUpdate, finishedAt: "2026-01-02T01:00:00.000Z" };
    const brandNew = {
      id: "bap-cap-unit-new",
      startedAt: new Date(Date.UTC(2026, 0, 3)).toISOString(),
      finishedAt: null,
      people: [],
    } as unknown as BaptismSession;

    try {
      const { full } = await baptismStore.mergeRebuilt([updatedVersion, brandNew]);
      const all = await baptismStore.listSessions();

      assert.equal(full, 1, "the store is already full — the brand-new session must be refused, not evicted for");
      assert.equal(all.length, MAX_SESSIONS, "the store must hold exactly what it held before — an update never changes the count");
      assert.ok(!all.some((s) => s.id === brandNew.id), "the refused session must not be in the store");

      const stillKept = all.find((s) => s.id === keptId);
      assert.deepStrictEqual(stillKept, kept, "an untouched existing session must survive byte-identical — never evicted");

      const nowUpdated = all.find((s) => s.id === updateId);
      assert.equal(nowUpdated?.finishedAt, "2026-01-02T01:00:00.000Z", "the update must still land even though the store is at the cap");
    } finally {
      await dropSessions(baptismStore, filler.map((f) => f.id));
      await baptismStore.deleteSession(keptId);
      await baptismStore.deleteSession(updateId);
    }
  });

  // The save-failure note's own Rebuild offer clears an entry by id, only
  // for a session mergeRebuilt ACTUALLY wrote — never one merely planned. A
  // bare added COUNT cannot say
  // which of several candidates landed, so this proves addedIds names exactly
  // the one the cap let through, in the order offered, and never the update
  // (which was never "added" at all) or the one the cap turned away.
  it("addedIds names exactly the sessions that fit, never an update and never the one the cap turned away", async () => {
    const keptId = "bap-cap-ids-kept";
    const firstNewId = "bap-cap-ids-first-new";
    const secondNewId = "bap-cap-ids-second-new";
    const kept = { id: keptId, startedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(), finishedAt: null, people: [] } as unknown as BaptismSession;
    await baptismStore.addSession(kept);

    // Exactly ONE slot free under the cap.
    const before = await baptismStore.listSessions();
    const filler = Array.from({ length: Math.max(0, MAX_SESSIONS - 1 - before.length) }, (_, i) => session(60_000 + i));
    if (filler.length > 0) await baptismStore.addSessions(filler);
    assert.equal((await baptismStore.listSessions()).length, MAX_SESSIONS - 1, "precondition: exactly one slot free");

    const firstNew = { id: firstNewId, startedAt: new Date(Date.UTC(2026, 0, 4)).toISOString(), finishedAt: null, people: [] } as unknown as BaptismSession;
    const secondNew = { id: secondNewId, startedAt: new Date(Date.UTC(2026, 0, 5)).toISOString(), finishedAt: null, people: [] } as unknown as BaptismSession;
    const updatedKept = { ...kept, finishedAt: "2026-01-01T01:00:00.000Z" };

    try {
      const { added, addedIds, full } = await baptismStore.mergeRebuilt([updatedKept, firstNew, secondNew]);
      assert.equal(full, 1, "only one of the two brand-new sessions fits");
      assert.equal(added, 1, "added must equal addedIds.size, by construction");
      assert.deepEqual(
        [...addedIds],
        [firstNewId],
        "addedIds must name the ONE that actually landed, in the order offered — never the update, never the one the cap turned away",
      );

      const all = await baptismStore.listSessions();
      assert.ok(all.some((s) => s.id === firstNewId), "the first new session must actually be in the store");
      assert.ok(!all.some((s) => s.id === secondNewId), "the second new session must not be in the store");
    } finally {
      await dropSessions(baptismStore, filler.map((f) => f.id));
      await baptismStore.deleteSession(keptId);
      await baptismStore.deleteSession(firstNewId);
      await baptismStore.deleteSession(secondNewId);
    }
  });
});

// mergeRebuilt's own eviction contract (see its doc
// comment) never evicts, but addSession's DOES, at the cap — and addSession
// reads file.sessions directly rather than a freshly-sorted view, trusting
// every earlier append to have kept it newest-first. mergeRebuilt broke that:
// it pushed a restored session at the tail of the array regardless of its
// own startedAt, so a session restored from last Sunday landed in the
// "oldest" storage position even though it was the newest thing in the
// store. The very next live Finish then evicted THAT session instead of one
// genuinely years old.
describe("mergeRebuilt keeps storage newest-first, so eviction takes the oldest", () => {
  it("a session a rebuild restores is not the one the next live Finish evicts at the cap", async () => {
    const before = await baptismStore.listSessions();
    const fillerCount = Math.max(0, MAX_SESSIONS - 1 - before.length);
    const base = Date.UTC(2020, 0, 1);
    const filler: BaptismSession[] = Array.from({ length: fillerCount }, (_, i) => ({
      id: `bap-evict-filler-${i}`,
      startedAt: new Date(base + i * 86_400_000).toISOString(),
      finishedAt: new Date(base + i * 86_400_000 + 60_000).toISOString(),
      people: [{ testimonyMs: 1, baptizeMs: 1 }],
    }) as unknown as BaptismSession);
    await baptismStore.addSessions(filler);
    assert.equal((await baptismStore.listSessions()).length, MAX_SESSIONS - 1, "precondition: exactly one slot free before the restore");

    const restoredId = "bap-evict-restored";
    const restored = {
      id: restoredId,
      startedAt: new Date(Date.UTC(2026, 8, 20, 15)).toISOString(), // last Sunday
      finishedAt: new Date(Date.UTC(2026, 8, 20, 16)).toISOString(),
      people: [{ testimonyMs: 1, baptizeMs: 1 }],
    } as unknown as BaptismSession;

    const liveId = "bap-evict-live";
    try {
      const r = await baptismStore.mergeRebuilt([restored]);
      assert.equal(r.added, 1, "precondition: the restore landed");

      // Tomorrow's live Finish, arriving at the cap.
      await baptismStore.addSession({
        id: liveId,
        startedAt: new Date(Date.UTC(2026, 8, 27, 15)).toISOString(),
        finishedAt: new Date(Date.UTC(2026, 8, 27, 16)).toISOString(),
        people: [{ testimonyMs: 1, baptizeMs: 1 }],
      } as unknown as BaptismSession);

      const ids = new Set((await baptismStore.listSessions()).map((s) => s.id));
      assert.ok(ids.has(restoredId), `the just-restored ${restoredId} was evicted while sessions from 2020 were kept`);
      assert.ok(!ids.has(filler[0]!.id), "the oldest filler session (2020-01-01) should be the one evicted instead");
    } finally {
      await dropSessions(baptismStore, filler.map((f) => f.id));
      await baptismStore.deleteSession(restoredId);
      await baptismStore.deleteSession(liveId);
    }
  });
});

/** Reach into the store's own internals to write a shape no CURRENT write path
 *  can produce — v1.23.0's addSession prepended rather than replacing by id,
 *  so finish, undo, finish left TWO rows sharing one id on an upgraded box.
 *  This is what is already sitting in such a box's baptism.json, not
 *  something addSession/addSessions/mergeRebuilt (all id-aware now) could
 *  ever write. Goes straight through the store's own update() so the
 *  in-process cache stays consistent with what a later listSessions() reads —
 *  a raw fs.writeFile here would leave the cache stale. */
type RawBaptismFile = { current: unknown; sessions: BaptismSession[] };
type RawStore = { update: (f: (c: RawBaptismFile) => RawBaptismFile) => Promise<RawBaptismFile> };
function internalsOf(): RawStore {
  return (baptismStore as unknown as { store: RawStore }).store;
}

// Pre-existing (not new in this release): sessions v1.23.0 saved twice under
// one id were counted twice by every reader of listSessions() — the route,
// and linkBaptisms downstream of it in History.
describe("listSessions dedupes a session stored twice under one id", () => {
  it("counts it once, keeping the later finish, and logs once — without touching the file", async (t) => {
    const id = "bap-dup-v1230";
    const earlier = {
      id,
      startedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
      finishedAt: new Date(Date.UTC(2026, 0, 1, 0, 10)).toISOString(),
      people: [{ testimonyMs: 60_000, baptizeMs: 30_000 }],
      title: null,
      serviceTypeId: null,
      planId: null,
    } as unknown as BaptismSession;
    const later = {
      ...earlier,
      finishedAt: new Date(Date.UTC(2026, 0, 1, 0, 20)).toISOString(),
      people: [{ testimonyMs: 90_000, baptizeMs: 45_000 }],
    } as unknown as BaptismSession;

    const internals = internalsOf();
    const warned = captureConsole(t, "warn");
    const warnLines = () => warned.filter((l) => l.startsWith("[baptism]") && l.includes("more than once"));
    try {
      await internals.update((file) => ({ ...file, sessions: [earlier, later] }));

      const all = await baptismStore.listSessions();
      const mine = all.filter((s) => s.id === id);
      assert.equal(mine.length, 1, "GET /api/baptism/sessions must count this id once, not twice");
      assert.equal(mine[0]!.finishedAt, later.finishedAt, "the later finish wins");
      assert.equal(warnLines().length, 1, "a stored duplicate must be logged on a tagged line");
      // Every History and Baptisms read goes through listSessions(): the same
      // duplicates are announced once, not on every read.
      await baptismStore.listSessions();
      assert.equal(warnLines().length, 1, "the same duplicates were logged again on the next read");

      // Read-side only: the raw storage this test wrote is unchanged by that read.
      const raw = (await internals.update((file) => file)) as { sessions: BaptismSession[] };
      assert.equal(raw.sessions.filter((s) => s.id === id).length, 2, "listSessions() must not rewrite or prune the file");
    } finally {
      await internals.update((file) => ({ ...file, sessions: file.sessions.filter((s) => s.id !== id) }));
    }
  });
});

// Pre-existing (not new in this release): a history merge moves baptism.csv
// to the target's archive directory (mergeArchives, history-edit.ts) but
// never re-keyed the stored sessions, which kept the source's serviceKey —
// orphaned once the merge deletes the source's own service record.
describe("rekeyServiceKey", () => {
  it("moves every session recorded under the source key onto the target, leaving others alone", async () => {
    const moved1 = { ...session(900), serviceKey: "src-key" } as BaptismSession;
    const moved2 = { ...session(901), serviceKey: "src-key" } as BaptismSession;
    const untouched = { ...session(902), serviceKey: "other-key" } as BaptismSession;
    await baptismStore.addSessions([moved1, moved2, untouched]);
    try {
      const moved = await baptismStore.rekeyServiceKey("src-key", "tgt-key");
      assert.equal(moved.size, 2, "exactly the two sessions under the source key must move");
      assert.deepEqual([...moved].sort(), [moved1.id, moved2.id].sort(), "the ids returned must be the ones that actually moved");

      const all = await baptismStore.listSessions();
      assert.equal(all.find((s) => s.id === moved1.id)?.serviceKey, "tgt-key");
      assert.equal(all.find((s) => s.id === moved2.id)?.serviceKey, "tgt-key");
      assert.equal(all.find((s) => s.id === untouched.id)?.serviceKey, "other-key", "an unrelated session's key must not change");
      assert.equal((await baptismStore.rekeyServiceKey("src-key", "tgt-key")).size, 0, "nothing left under the source key on a second call");
    } finally {
      await baptismStore.deleteSession(moved1.id);
      await baptismStore.deleteSession(moved2.id);
      await baptismStore.deleteSession(untouched.id);
    }
  });

  it("is a no-op for an empty, missing or identical key, and does not write", async () => {
    const spy = spyOnWrite();
    try {
      assert.equal((await baptismStore.rekeyServiceKey("", "tgt")).size, 0);
      assert.equal((await baptismStore.rekeyServiceKey("src", "")).size, 0);
      assert.equal((await baptismStore.rekeyServiceKey("same", "same")).size, 0);
      assert.equal((await baptismStore.rekeyServiceKey("nothing-recorded-under-this-key", "tgt")).size, 0);
      assert.equal(spy.calls(), 0, "no session moved, so nothing should reach the underlying write");
    } finally {
      spy.restore();
    }
  });
});

describe("deleteSession", () => {
  it("does not write for an id that is not stored, so a refused save cannot fail it", async () => {
    // It built a fresh filtered file whatever it found, and update() only skips
    // the write for the draft it handed out; so a delete of nothing was a whole
    // write, and a store refusing saves answered it with a 500 instead of false.
    const spy = spyOnWrite();
    try {
      assert.equal(await baptismStore.deleteSession("bap-never-stored"), false);
      assert.equal(spy.calls(), 0, "nothing was deleted, so nothing should reach the underlying write");
    } finally {
      spy.restore();
    }
  });

  it("still writes, and says so, for an id that is stored", async () => {
    await baptismStore.addSession(session(801));
    const spy = spyOnWrite();
    try {
      assert.equal(await baptismStore.deleteSession("bap-801"), true);
      assert.equal(spy.calls(), 1);
      assert.ok(!(await baptismStore.listSessions()).some((s) => s.id === "bap-801"));
    } finally {
      spy.restore();
    }
  });
});
