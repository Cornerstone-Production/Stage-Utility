// The BaptismSession builder past-sessions.test.tsx and trends-card.test.tsx share.
// `people` is deliberately NOT defaulted: each file's own default is load-bearing
// (past-sessions.test.tsx has one person mid-testimony, baptizeMs 0, to prove Baptized
// counts real baptisms, never people.length; trends-card.test.tsx has both baptized,
// to prove averages divide by the right count). Unifying them would silently change
// what one file asserts, so each keeps its own thin `session(overrides)` wrapper.
// TEST-ONLY: no `.test.` in the name so `npm test`'s glob skips it.

export function baptismSessionFixture(overrides: Partial<BaptismSession> = {}): BaptismSession {
  return {
    id: "bap-1",
    startedAt: "2026-09-20T15:00:00.000Z",
    finishedAt: "2026-09-20T15:17:23.000Z",
    people: [],
    title: "Sunday Gathering",
    serviceTypeId: null,
    planId: null,
    serviceKey: "weekend:plan-1:1100",
    ...overrides,
  };
}
