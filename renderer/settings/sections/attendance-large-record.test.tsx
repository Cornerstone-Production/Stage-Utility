// A long attendance recording plots without throwing.
//
// `Math.max(...values)` passes one argument per element, and V8 refuses past
// roughly 120,000 of them with "Maximum call stack size exceeded". The server
// accepts and returns a record of that size, so the service page has to draw it:
// it used to show "Something went wrong" instead.
//
// NOT asserted here, because jsdom cannot see it: that the plotted line is the
// right shape. Driven in a browser against a seeded 200,000-sample record.

import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";

import { attendanceRecord } from "@main/services/fixtures/history-records";
import { installRenderDom, mountInAct, settle as sharedSettle } from "../../test-dom.js";

const teardown = installRenderDom();

const { render, screen, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { AttendanceDetail } = await import("./attendance-history-section.js");

const T0 = Date.parse("2026-09-17T20:15:00.000Z");
const SAMPLES = 200_000;

// serviceTypeName and openingItemId are left to the builder: the chart and its stats read
// neither (attendance-history-section.tsx:125-225, service-window.ts:39).
const BIG = attendanceRecord({
  serviceKey: "1:2:3",
  serviceTypeId: "1",
  planId: "2",
  planTitle: "Night of Worship",
  seriesTitle: null,
  serviceDate: "2026-09-17",
  serviceTimeId: "3",
  serviceTimeStartsAt: new Date(T0).toISOString(),
  startedAt: new Date(T0).toISOString(),
  serviceStartedAt: new Date(T0).toISOString(),
  endedAt: new Date(T0 + SAMPLES * 1000).toISOString(),
  samples: Array.from({ length: SAMPLES }, (_, i) => ({
    t: new Date(T0 + i * 1000).toISOString(),
    attendance: 100 + (i % 50),
    occupancy: 200 + (i % 70),
  })),
  attendanceBaseline: 100,
  totalAttendance: 150,
  peakAttendance: 149,
  peakOccupancy: 269,
  minOccupancy: 200,
  lastAttendance: 120,
  lastOccupancy: 220,
});

beforeEach(() => localStorage.clear());
afterEach(cleanup);
after(async () => {
  cleanup();
  await sharedSettle({ turns: 10 });
  teardown();
});

test("a 200,000-sample attendance record draws its chart", async () => {
  await mountInAct(
    render,
    React.createElement(AttendanceDetail, { detail: BIG, timeline: null }),
  );
  assert.ok(screen.getByLabelText(/Attendance and in-room occupancy/), "no chart");
});
