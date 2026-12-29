// Resi's encoder, input and decoder answers as readings. The shapes are the ones a
// signed-in Studio session receives; every name and value here is invented.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readDecoder, readInputs, readTelemetry } from "./resi-readings.js";

const TELEMETRY = {
  status: "started",
  lastUpdate: "2026-01-04T15:00:00.000Z",
  encoderName: "Slate Encoder",
  currentEventId: "event-1",
  videoInputSource: "SDI",
  averageBandwidth: 19.04,
  totalMemory: 8_000_000_000,
  freeMemory: 5_600_000_000,
  encoderVersion: "6.14.2",
  sensorData: ["coretemp-isa-0000", "temp1:        +27.8°C  (crit = +119.0°C)", "Package id 0:  +37.0°C  (high = +80.0°C, crit = +100.0°C)"],
  cpuData: [
    "Linux 5.15.0 (unit)  01/04/26  _x86_64_  (4 CPU)",
    "",
    "15:00:00     CPU    %usr   %nice    %sys %iowait    %irq   %soft  %steal  %guest  %gnice   %idle",
    "15:00:01     all   20.00    0.00    2.50    0.00    0.00    0.50    0.00    0.00    0.00   77.00",
    "15:00:01       0   90.00    0.00    2.50    0.00    0.00    0.50    0.00    0.00    0.00    7.00",
  ],
  nics: [
    { name: "eth0", mac: "02:00:00:00:00:01", up: false, ipV4s: [] },
    { name: "eth1", mac: "02:00:00:00:00:02", up: true, ipV4s: [{ ip: "192.168.1.50" }] },
  ],
};

describe("an encoder's telemetry", () => {
  test("every reading the page shows", () => {
    assert.deepEqual(readTelemetry(TELEMETRY), {
      name: "Slate Encoder",
      eventId: "event-1",
      input: "SDI",
      mbps: 19.04,
      cpu: 23,
      tempC: 37,
      memUsed: 2_400_000_000,
      memTotal: 8_000_000_000,
      linkUp: true,
      version: "6.14.2",
    });
  });

  test("no address leaves it", () => {
    const text = JSON.stringify(readTelemetry(TELEMETRY));
    assert.doesNotMatch(text, /02:00|192\.168|eth/);
  });

  test("temp1 is read when there is no package line", () => {
    assert.equal(readTelemetry({ sensorData: ["temp1: +27.8°C (crit = +119.0°C)"] }).tempC, 27.8);
  });

  test("a table with no aggregate row, or none at all, is no CPU reading", () => {
    assert.equal(readTelemetry({ cpuData: TELEMETRY.cpuData.slice(0, 3) }).cpu, null);
    assert.equal(readTelemetry({ cpuData: ["all 1 2 3"] }).cpu, null);
  });

  test("every network link down is down; none listed is unknown", () => {
    assert.equal(readTelemetry({ nics: [{ up: false }] }).linkUp, false);
    assert.equal(readTelemetry({ nics: [] }).linkUp, null);
  });

  test("an answer of the wrong shape is unknown everywhere, never a throw", () => {
    const wrong = { averageBandwidth: "19", totalMemory: 1, freeMemory: 2, sensorData: "hot", cpuData: [null, 7], nics: [null], encoderName: 4 };
    for (const raw of [undefined, null, [], "text", {}, wrong]) {
      const nulls = Object.values(readTelemetry(raw)).filter((v) => v !== null);
      assert.deepEqual(nulls, raw === wrong ? [1] : [], JSON.stringify(raw));
    }
  });
});

describe("an encoder's inputs", () => {
  const format = (available: unknown, description: string | null = "1920x1080 at 60000/1001 fps (progressive)") => ({ name: "auto", available, description });
  const inputs = (...cards: unknown[][]) => ({ lastUpdate: "2026-01-04T15:00:00.000Z", captureCardList: cards.map((formats) => ({ name: "card", formats })) });

  test("a card with a signal, and its format", () => {
    assert.deepEqual(readInputs(inputs([format(true)])), { reportedAt: "2026-01-04T15:00:00.000Z", present: true, format: "1080p59.94" });
  });

  test("one card of two is a signal", () => {
    assert.equal(readInputs(inputs([format(false, null)], [format(true)])).present, true);
  });

  test("no card with a signal is no input", () => {
    const got = readInputs(inputs([format(false, null)], [format(false, null)]));
    assert.equal(got.present, false);
    assert.equal(got.format, null);
  });

  test("a card that does not say is unknown, not lost", () => {
    assert.equal(readInputs(inputs([format(false, null)], [format(undefined)])).present, null);
    for (const raw of [null, {}, inputs(), inputs([])]) assert.equal(readInputs(raw).present, null, JSON.stringify(raw));
  });

  for (const [text, want] of [
    ["1920x1080 at 30000/1001 fps (interlaced)", "1080i29.97"],
    ["3840x2160 at 60 fps (progressive)", "2160p60"],
    ["1280x720 at 24000/1001 fps (progressive)", "720p23.98"],
    ["Something new", "Something new"],
  ] as const) {
    test(`${text} reads as ${want}`, () => assert.equal(readInputs(inputs([format(true, text)])).format, want));
  }
});

describe("a decoder", () => {
  const ROW = {
    venue: { uuid: "venue-1", userName: "Juniper Room", planName: "plan", active: true },
    decoderStatus: {
      status: "playing",
      eventName: "Morning service",
      position: "01:25:17",
      buffer: "01:25:42",
      lanMode: true,
      serialNumber: "SERIAL",
      playerVersion: "3.8.1",
      averageBandwidth: 7.85,
      model: "Ray",
    },
  };

  test("every reading the page shows, and no serial number", () => {
    assert.deepEqual(readDecoder(ROW), {
      id: "venue-1",
      name: "Juniper Room",
      state: "playing",
      reported: "playing",
      event: "Morning service",
      positionSec: 5117,
      bufferSec: 25,
      mbps: 7.85,
      model: "Ray",
      version: "3.8.1",
      lanMode: true,
    });
  });

  test("a word other than playing is kept as Resi's word", () => {
    const got = readDecoder({ ...ROW, decoderStatus: { status: "idle" } });
    assert.equal(got?.state, "other");
    assert.equal(got?.reported, "idle");
  });

  test("a position ahead of its buffer, or either unreadable, holds nothing", () => {
    for (const [position, buffer] of [["00:00:30", "00:00:10"], ["soon", "00:00:10"], ["00:00:01", undefined], ["00:99:00", "01:00:00"]]) {
      assert.equal(readDecoder({ ...ROW, decoderStatus: { position, buffer } })?.bufferSec, null, `${position} ${buffer}`);
    }
  });

  test("a venue with no decoder report is unknown; a row with no venue id is not a decoder", () => {
    assert.equal(readDecoder({ venue: { uuid: "venue-1" } })?.state, "unknown");
    for (const raw of [null, {}, { venue: {} }, { venue: { uuid: "" } }]) assert.equal(readDecoder(raw), null);
  });
});
