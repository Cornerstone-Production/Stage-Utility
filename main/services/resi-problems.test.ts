// When an encoder's problem starts and ends, what /log says, and when a rule on one fires.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import type { ResiDevice, ResiDevicesDTO, ResiEncoderDevice, ResiProblem } from "../types/resi.js";
import { AUTOMATION_TRIGGERS } from "./automation-triggers.js";
import { ResiProblems, type EncoderObservation } from "./resi-problems.js";

const NOW = Date.parse("2026-01-04T15:00:00Z");
const LIVE: EncoderObservation = { state: "live", lastReport: "2026-01-04T14:59:50Z", inputPresent: true, eventId: "event-1", stream: null };
const OFF: EncoderObservation = { ...LIVE, state: "off-air", inputPresent: false, eventId: null };
const UNKNOWN: EncoderObservation = { ...LIVE, state: "unknown", inputPresent: null, eventId: null };
const SILENT: EncoderObservation = { ...UNKNOWN, state: "stopped-reporting", lastReport: "2026-01-04T14:49:00Z" };
const audio = (channels: number | null, eventId = "event-1"): EncoderObservation => ({
  ...LIVE,
  eventId,
  stream: { video: null, audio: channels === 0 ? null : { codec: "AAC", sampleRate: null, channels, kbps: null } },
});

/** Each read in turn, 15 s apart: the kinds of problem after each. */
function run(...reads: EncoderObservation[]): string[] {
  const problems = new ResiProblems();
  return reads.map((r, i) => problems.observe("a", "Slate Encoder", r, NOW + i * 15_000).map((p) => p.kind).join());
}

describe("no input signal", () => {
  const LOST = { ...LIVE, inputPresent: false };
  const MUTE = { ...LIVE, inputPresent: null };
  for (const [what, reads, want] of [
    ["starts on the first read that says so, ends when the signal is back", [LIVE, LOST, LIVE], ["", "no-input", ""]],
    ["holds while a read does not say, or Resi does not list it", [LOST, MUTE, UNKNOWN, LOST], ["no-input", "no-input", "no-input", "no-input"]],
    ["ends when the encoder stops", [LOST, OFF], ["no-input", ""]],
    ["is not a problem off air, or when nothing says", [OFF, MUTE], ["", ""]],
  ] as const) {
    test(what, (t) => {
      recordConsole(t);
      assert.deepEqual(run(...reads), want);
    });
  }
});

describe("missing audio channels", () => {
  for (const [what, reads, want] of [
    ["two low reads in a row, not one", [audio(8), audio(2), audio(8), audio(2), audio(2)], ["", "", "", "", "missing-audio"]],
    ["a read that says nothing breaks the row", [audio(8), audio(2), LIVE, audio(2), audio(2)], ["", "", "", "", "missing-audio"]],
    ["once started, a read that says nothing does not end it; the count coming back does", [audio(8), audio(2), audio(2), LIVE, audio(null), audio(6), audio(8)], ["", "", "missing-audio", "missing-audio", "missing-audio", "missing-audio", ""]],
    ["no audio at all is none of them", [audio(2), audio(0), audio(0)], ["", "", "missing-audio"]],
    ["another broadcast starts its own count", [audio(8), audio(2, "event-2"), audio(2, "event-2")], ["", "", ""]],
    ["and ends one from the last", [audio(8), audio(2), audio(2), audio(2, "event-2")], ["", "", "missing-audio", ""]],
    ["a stream that never had audio has lost none", [audio(0), audio(0)], ["", ""]],
  ] as const) {
    test(what, (t) => {
      recordConsole(t);
      assert.deepEqual(run(...reads), want);
    });
  }

  test("it says how many of how many", (t) => {
    recordConsole(t);
    const p = new ResiProblems();
    for (const n of [8, 2]) p.observe("a", "Slate", audio(n), NOW);
    assert.deepEqual(p.observe("a", "Slate", audio(2), NOW), [{ kind: "missing-audio", since: "2026-01-04T15:00:00.000Z", channels: 2, expected: 8 }]);
  });
});

test("an encoder that stopped reporting is dated from its last report", (t) => {
  recordConsole(t);
  assert.deepEqual(new ResiProblems().observe("a", "Slate", SILENT, NOW), [{ kind: "stopped-reporting", since: "2026-01-04T14:49:00Z" }]);
});

test("one that reported between two silences is dated from the later", (t) => {
  recordConsole(t);
  const p = new ResiProblems();
  p.observe("a", "Slate", SILENT, NOW);
  assert.equal(p.observe("a", "Slate", { ...SILENT, lastReport: "2026-01-04T14:55:00Z" }, NOW)[0]?.since, "2026-01-04T14:55:00Z");
});

test("each start and end is one line", (t) => {
  const said = recordConsole(t);
  const lost = { ...audio(8), inputPresent: false };
  run(lost, lost, audio(8), audio(2), audio(2), audio(2), audio(8), SILENT, SILENT, audio(8), lost, OFF);
  assert.deepEqual(said.text(), [
    "[resi] Slate Encoder: no input signal",
    "[resi] Slate Encoder: input signal is back",
    "[resi] Slate Encoder: audio channels missing, 2 of 8",
    "[resi] Slate Encoder: audio channels are back",
    "[resi] Slate Encoder: stopped reporting",
    "[resi] Slate Encoder: reporting again",
    "[resi] Slate Encoder: no input signal",
    "[resi] Slate Encoder: no longer waiting for an input signal, the encoder stopped",
  ]);
});

describe("the triggers", () => {
  const T1 = "2026-01-04T15:00:00.000Z";
  const T2 = "2026-01-04T15:20:00.000Z";
  const device = (id: string, ...problems: ResiProblem[]): ResiDevice => ({ kind: "encoder", id, problems }) as unknown as ResiEncoderDevice;
  const shot = (devices: ResiDevice[] | null, connected = true): ResiDevicesDTO => ({ connected, updatedAt: null, devices });
  const lost = (since: string): ResiProblem => ({ kind: "no-input", since });
  const fired = (prev: ResiDevicesDTO, next: ResiDevicesDTO, params = {}, id = "resi.input-lost") => AUTOMATION_TRIGGERS[id]!.didFire(prev, next, params, NOW);

  for (const [what, prev, next, want] of [
    ["a problem that was not there", shot([device("a")]), shot([device("a", lost(T1))]), true],
    ["one that is still there", shot([device("a", lost(T1))]), shot([device("a", lost(T1))]), false],
    ["one still there after an outage", shot([device("a", lost(T1))], false), shot([device("a", lost(T1))]), false],
    ["one that began during an outage", shot([device("a")], false), shot([device("a", lost(T2))]), true],
    ["a second occurrence", shot([device("a", lost(T1))]), shot([device("a", lost(T2))]), true],
    ["one already there at the first read", shot(null), shot([device("a", lost(T1))]), false],
    ["one an encoder already had when it was first watched", shot([device("b")]), shot([device("a", lost(T1)), device("b")]), false],
    ["one that ended", shot([device("a", lost(T1))]), shot([device("a")]), false],
    ["the devices going unread", shot([device("a")]), shot(null), false],
    ["another problem", shot([device("a")]), shot([device("a", { kind: "stopped-reporting", since: T1 })]), false],
  ] as const) {
    test(`${what}: ${want ? "fires" : "does not fire"}`, () => assert.equal(fired(prev, next), want));
  }

  test("the encoder chosen narrows it; blank is any", () => {
    const [prev, next] = [shot([device("a"), device("b")]), shot([device("a"), device("b", lost(T1))])];
    assert.deepEqual([{ encoder: "a" }, { encoder: "b" }, { encoder: "" }, {}].map((p) => fired(prev, next, p)), [false, true, true, true]);
  });

  test("audio has its own trigger", () => {
    const next = shot([device("a", { kind: "missing-audio", since: T1, channels: 2, expected: 8 })]);
    assert.equal(fired(shot([device("a")]), next, {}, "resi.audio-lost"), true);
    assert.equal(fired(shot([device("a")]), next), false);
  });
});
