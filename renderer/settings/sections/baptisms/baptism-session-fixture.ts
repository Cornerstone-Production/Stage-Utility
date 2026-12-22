// The BaptismSession builder past-sessions.test.tsx and trends-card.test.tsx share.
// `people` is deliberately NOT defaulted: each file's own default is load-bearing
// (one person mid-testimony vs both baptized), so each keeps its own thin wrapper.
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
