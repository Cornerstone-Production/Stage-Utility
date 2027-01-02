// resi-text.test.ts — every reading, state and problem as the page words it, against the
// approved mockup's words.

import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import type { ResiProblem } from "@main/types/resi";
import { decoder, encoder } from "../../test-fixtures/resi-devices.js";
import { channelsOf, clock, DASH, groupsOf, previewNote, problemAge, problemText, soundNote, stateOf } from "./resi-text.js";

const rows = (d: Parameters<typeof groupsOf>[0]) => Object.fromEntries(groupsOf(d).flatMap((g) => g.rows.map((r) => [`${g.title}/${r.label}`, r.value])));
const badRows = (d: Parameters<typeof groupsOf>[0]) => groupsOf(d).flatMap((g) => g.rows.filter((r) => r.bad).map((r) => r.label));
const since = "2026-12-28T15:00:00.000Z";

describe("readings", () => {
  test("a live encoder", () => {
    assert.deepEqual(rows(encoder()), {
      "Signal/Input": "SDI",
      "Signal/Input format": "1080p59.94",
      "Stream/Video": "HEVC 1080p59.94",
      "Stream/Video bit rate": "6 Mbps",
      "Stream/Audio": "AAC 48 kHz, 8 channels",
      "Stream/Audio bit rate": "1024 kbps",
      "Stream/Upload now": "19.0 Mbps",
      "Machine/CPU": "23%",
      "Machine/Temperature": "37 \u00b0C",
      "Machine/Memory": "2.4 of 8.0 GB",
      "Machine/Network link": "Up",
      "Machine/Version": "6.14.2",
    });
    assert.deepEqual(badRows(encoder()), []);
  });

  test("a playing decoder", () => {
    assert.deepEqual(rows(decoder()), {
      "Playing/Event": "Morning service",
      "Playing/Position": "00:18:16",
      "Playing/Held in buffer": "25 s",
      "Stream/Video": "HEVC 1080p59.94",
      "Stream/Audio": "AAC 48 kHz, 8 channels",
      "Stream/Download now": "7.9 Mbps",
      "Machine/Model": "Ray",
      "Machine/Player version": "3.8.1",
      "Machine/LAN mode": "On",
    });
  });

  test("a short buffer is in seconds, and the long one of a paused decoder is a time", () => {
    const held = (bufferSec: number) => rows(decoder({ bufferSec }))["Playing/Held in buffer"];
    assert.deepEqual([0, 59.6, 60, 1965].map(held), ["0 s", "59 s", "00:01:00", "00:32:45"]);
  });

  test("a reading Resi did not give is a dash, and nothing sent is a zero", () => {
    const blank = encoder({ input: null, inputFormat: null, inputPresent: null, stream: null, mbps: null, cpu: null, tempC: null, memUsed: null, linkUp: null, version: "" });
    assert.deepEqual([...new Set(Object.values(rows(blank)))], [DASH]);
    const none = decoder({ event: null, positionSec: null, bufferSec: null, stream: null, mbps: null, model: null, version: null, lanMode: null });
    assert.deepEqual([...new Set(Object.values(rows(none)))], [DASH]);
    assert.equal(rows(encoder({ mbps: 0 }))["Stream/Upload now"], "0 Mbps");
    assert.equal(rows(encoder({ linkUp: false }))["Machine/Network link"], "Down");
    assert.equal(rows(decoder({ lanMode: false }))["Machine/LAN mode"], "Off");
  });

  test("the reading a problem is about is marked, and only that one", () => {
    const noInput = encoder({ inputPresent: false, problems: [{ kind: "no-input", since }] });
    assert.equal(rows(noInput)["Signal/Input format"], "No signal");
    assert.deepEqual(badRows(noInput), ["Input format"]);
    // Off air with nothing plugged in is no fault.
    assert.deepEqual(badRows(encoder({ state: "off-air", inputPresent: false })), []);

    const two = encoder({ problems: [{ kind: "missing-audio", since, channels: 2, expected: 8 }] }, 2);
    assert.equal(rows(two)["Stream/Audio"], "AAC 48 kHz, 2 of 8 channels");
    assert.deepEqual(badRows(two), ["Audio"]);
    assert.deepEqual(channelsOf(two), { drawn: 8, present: 2 });

    const gone = encoder({ problems: [{ kind: "missing-audio", since, channels: 0, expected: 8 }], stream: { ...encoder().stream!, audio: null } });
    assert.equal(rows(gone)["Stream/Audio"], "0 of 8 channels");
    assert.equal(rows(encoder({ stream: { ...encoder().stream!, audio: null } }))["Stream/Audio"], "None");
    assert.equal(rows(encoder({}, 1))["Stream/Audio"], "AAC 48 kHz, 1 channel");
  });
});

test("states, and a decoder's own word for one Stage Utility does not know", () => {
  assert.deepEqual(
    [encoder(), encoder({ state: "off-air" }), encoder({ state: "stopped-reporting" }), encoder({ state: "unknown" }), decoder(), decoder({ state: "other", reported: "paused" }), decoder({ state: "other", reported: null })].map((d) => {
      const { label, tone } = stateOf(d);
      return `${label}, ${tone}`;
    }),
    ["Live, live", "Off air, quiet", "Stopped reporting, warn", "Unreachable, fault", "Playing, live", "Paused, quiet", "Not playing, quiet"],
  );
});

test("problems", () => {
  const now = Date.parse(since);
  const silent = (min: number): ResiProblem => ({ kind: "stopped-reporting", since: new Date(now - min * 60_000).toISOString() });
  assert.deepEqual(
    [{ kind: "no-input", since } as const, { kind: "missing-audio", since, channels: 2, expected: 8 } as const, silent(11.2), silent(59), silent(125)].map((p) => [problemText(p), problemAge(p, now)].filter(Boolean).join(" ")),
    ["No input signal", "Audio channels missing: 2 of 8", "Stopped reporting 11 min ago", "Stopped reporting 59 min ago", "Stopped reporting 2 h ago"],
  );
  assert.equal(clock(1122), "00:18:42");
});

test("what is said of a preview's sound: which copy, and why channels are missing", () => {
  const note = (copy: "dash" | "hls", carried: number | null, handed: number | null, unheard: "unread" | "silent" | null = null, declared = 8) => previewNote(declared, { copy, carried, handed }, unheard);
  assert.equal(note("dash", 8, 8), null);
  assert.equal(note("dash", 8, null), null, "blamed before the browser had answered");
  assert.equal(note("hls", 8, 8), "Playing the backup stream");
  // Every channel is in the copy and the browser hands over fewer.
  assert.equal(note("dash", 8, 2), "This browser cannot split 8 channels");
  assert.equal(note("hls", 8, 2), "This browser cannot split 8 channels");
  // The backup itself has fewer.
  assert.equal(note("hls", 2, 2), "The backup stream has 2 of 8 channels");
  assert.equal(note("hls", 2, null), "The backup stream has 2 of 8 channels");
  // It does not say what it carries, so it cannot be told which.
  assert.equal(note("hls", null, 2), "Showing 2 of 8 channels");
  assert.equal(note("dash", null, 2), "Showing 2 of 8 channels");
  // Nothing heard is never put down to splitting or to the copy, stereo and 8 channels alike.
  for (const [copy, carried, handed, declared] of [["dash", 8, null, 8], ["hls", 8, 2, 8], ["hls", 2, 2, 8], ["dash", 2, null, 2]] as const) {
    assert.equal(note(copy, carried, handed, "silent", declared), "No sound measured. Safari does not share it; try Chrome.");
    assert.equal(note(copy, carried, handed, "unread", declared), "No sound measured");
  }
  assert.equal(soundNote(2, { copy: "dash", carried: 2, handed: 2 }), null);
});
