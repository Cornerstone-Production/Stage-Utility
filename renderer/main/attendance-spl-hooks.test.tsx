// The attendance and SPL display hooks, driven through the REAL api.ts over a
// fake EventSource and a stubbed fetch.
//
// Guards: (1) a late hydrate read must not overwrite a newer push, for the
// per-service attendance hooks and for useSplHistory (they were hand-rolled
// read-then-subscribe, so the read's setState ran last); (2) a failed read
// reaches /log instead of being swallowed; (3) resolveSplValue survives a saved
// meterId of "constructor". NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { installDom, settle, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { ok, stubFetchWithLog } from "../test-fixtures/fetch-log.js";

const teardown = installDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
(globalThis as unknown as { fetch: unknown }).fetch = async () => ok({});

const { render, cleanup, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const people = await import("./use-people-count-state.js");
const spl = await import("./use-spl-state.js");
const { __resetReplayCacheForTests } = await import("../lib/api.js");

after(() => unmountAndTeardown(cleanup, teardown));
beforeEach(() => {
  cleanup();
  __resetReplayCacheForTests();
});
afterEach(async () => {
  cleanup();
  await settle();
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Every read fails, except the SSE subscribe report, which is not under test. */
function failReads(url: string): unknown {
  if (url.includes("/api/events/subscribe")) return ok({});
  throw new TypeError("fetch failed");
}

function probe<T>(useIt: () => T): { current: T | undefined } {
  const seen: { current: T | undefined } = { current: undefined };
  function Probe(): React.ReactElement {
    seen.current = useIt();
    return React.createElement("output");
  }
  render(React.createElement(Probe));
  return seen;
}

describe("attendance hooks: newest wins", () => {
  test("a late attendance:getHistoryCurrent read does not overwrite a newer push", async () => {
    const read = deferred<unknown>();
    const f = stubFetchWithLog((url) => (url.includes("/api/events/subscribe") ? ok({}) : read.promise.then(ok)));
    try {
      const seen = probe(() => ({
        low: people.useLiveServiceLow(true),
        att: people.useLiveServiceAttendance(true),
        peaks: people.useLiveServicePeaks(true),
      }));
      await settle();
      await act(async () =>
        FakeEventSource.last!.push("attendance:history", { minOccupancy: 5, lastAttendance: 40, peakOccupancy: 90, peakAttendance: 60 }),
      );
      await settle();
      assert.equal(seen.current?.low, 5);

      read.resolve({ minOccupancy: 1, lastAttendance: 10, peakOccupancy: 20, peakAttendance: 15 });
      await settle();
      assert.deepEqual(seen.current, { low: 5, att: 40, peaks: { occupancy: 90, attendance: 60 } }, "the older read put stale numbers back");
    } finally {
      f.restore();
    }
  });

  test("a failed attendance read is on /log, and so is a failed average-occupancy read", async () => {
    const f = stubFetchWithLog(failReads);
    try {
      probe(() => [people.useLiveServiceLow(true), people.useServiceAvgOccupancy(true)]);
      await settle();
      const said = f.logs.filter((l) => l.tag === "attendance").map((l) => l.message);
      assert.ok(said.some((m) => /in-progress service record/.test(m)), `no line for the record read: ${said.join(" | ")}`);
      assert.ok(said.some((m) => /average service occupancy/.test(m)), `no line for the average read: ${said.join(" | ")}`);
    } finally {
      f.restore();
    }
  });
});

describe("useSplHistory", () => {
  test("a late spl:getHistoryCurrent read does not overwrite a newer push", async () => {
    const read = deferred<unknown>();
    const f = stubFetchWithLog((url) => (url.includes("/api/events/subscribe") ? ok({}) : read.promise.then(ok)));
    try {
      const seen = probe(() => spl.useSplHistory());
      await settle();
      await act(async () => FakeEventSource.last!.push("spl:history", { marker: "new" }));
      await settle();
      read.resolve({ marker: "old" });
      await settle();
      assert.equal((seen.current as unknown as { marker: string }).marker, "new");
    } finally {
      f.restore();
    }
  });

  test("a failed read is on /log", async () => {
    const f = stubFetchWithLog(failReads);
    try {
      probe(() => spl.useSplHistory());
      await settle();
      assert.ok(f.logs.some((l) => l.tag === "spl" && /could not read/.test(l.message)), JSON.stringify(f.logs));
    } finally {
      f.restore();
    }
  });
});

describe("resolveSplValue", () => {
  test('a saved meterId of "constructor" falls back to the first meter instead of throwing', () => {
    const dto = {
      connected: true,
      meters: { m1: { channelName: "Room", deviceName: "d", metrics: { "SPL A Slow": 82 } } },
    } as unknown as SplMetricsDTO;
    const r = spl.resolveSplValue(dto, "constructor", null);
    assert.equal(r?.value, 82);
    assert.equal(r?.meterLabel, "Room");
  });
});
