// The timing readers over a record whose item ended while the server was down (see
// main/services/interrupted-item.ts): a gap before the next item, and an end that is an
// estimate, with a length or, when nothing saw the item run, with none.

import assert from "node:assert/strict";
import { it } from "node:test";
import { timelineItem, timelineRecord } from "../../main/services/fixtures/history-records.js";
import { overrunStats } from "../settings/sections/history-service-header.js";
import { servicePacing } from "./service-pacing.js";

const at = (min: number) => new Date(Date.parse("2026-11-08T15:00:00.000Z") + min * 60_000).toISOString();
const items = (songs: Partial<ServiceTimelineItem>) => [
  timelineItem({ itemId: "welcome", title: "Welcome", sequence: 0, plannedLengthSec: 600, startedAt: at(0), endedAt: at(10), actualDurationSec: 600 }),
  timelineItem({ itemId: "songs", title: "Songs", sequence: 1, plannedLengthSec: 300, startedAt: at(10), endEstimated: true, ...songs }),
  timelineItem({ itemId: "response", title: "Response", sequence: 2, plannedLengthSec: 300, startedAt: at(20), endedAt: null, actualDurationSec: null }),
];

for (const [what, songs, overruns] of [
  ["with a length", { endedAt: at(17), actualDurationSec: 420 }, [0, 120]],
  ["with none", { endedAt: at(10), actualDurationSec: null }, [0]],
] as const) {
  it(`paces from the item on air, and judges only what was measured, after an estimated end ${what}`, () => {
    const tl = timelineRecord({ startedAt: at(0), endedAt: null, items: items(songs) });
    // 22 minutes in: Welcome's 10 planned and Songs' 5 are done, Response is 2 into its 5.
    assert.equal(servicePacing(tl, Date.parse(at(22))).deltaSec, (22 - 10 - 5 - 2) * 60);
    assert.equal(overrunStats(tl).avg, overruns.reduce<number>((a, b) => a + b, 0) / overruns.length);
  });
}
