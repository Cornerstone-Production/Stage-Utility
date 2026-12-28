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

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { installDom, settle, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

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

/** A read that fails as a dead network does. */
function down(): never {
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
  test("a late attendance:getHistoryCurrent read does not overwrite a newer push", async (t) => {
    const read = deferred<unknown>();
    fakeNetwork({ "GET /api/attendance/history/current": () => read.promise }, t);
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
  });

  test("a failed attendance read is on /log, and so is a failed average-occupancy read", async (t) => {
    const net = fakeNetwork({ "GET /api/attendance/history/current": down, "GET /api/attendance/history?summary": down }, t);
    probe(() => [people.useLiveServiceLow(true), people.useServiceAvgOccupancy(true)]);
    await settle();
    const said = net.logs.filter((l) => l.tag === "attendance").map((l) => l.message);
    assert.ok(said.some((m) => /in-progress service record/.test(m)), `no line for the record read: ${said.join(" | ")}`);
    assert.ok(said.some((m) => /average service occupancy/.test(m)), `no line for the average read: ${said.join(" | ")}`);
  });
});

describe("useSplHistory", () => {
  test("a late spl:getHistoryCurrent read does not overwrite a newer push", async (t) => {
    const read = deferred<unknown>();
    fakeNetwork({ "GET /api/spl/history/current": () => read.promise }, t);
    const seen = probe(() => spl.useSplHistory());
    await settle();
    await act(async () => FakeEventSource.last!.push("spl:history", { marker: "new" }));
    await settle();
    read.resolve({ marker: "old" });
    await settle();
    assert.equal((seen.current as unknown as { marker: string }).marker, "new");
  });

  test("a failed read is on /log", async (t) => {
    const net = fakeNetwork({ "GET /api/spl/history/current": down }, t);
    probe(() => spl.useSplHistory());
    await settle();
    assert.ok(net.logs.some((l) => l.tag === "spl" && /could not read/.test(l.message)), JSON.stringify(net.logs));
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
