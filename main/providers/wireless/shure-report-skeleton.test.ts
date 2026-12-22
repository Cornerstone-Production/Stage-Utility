// What each Shure receiver driver does with a REP frame, pinned from raw bytes so the
// shared report skeleton in ShureBaseProvider can be moved without a driver changing.
// Covers the per-model differences the other shure-* tests do not reach: CHAN_NAME
// length caps, the PSM's RF_MUTE and AUDIO_IN_LVL, the Axient SLOT envelope, the
// TX_TYPE / TX_AVAILABLE online rules, and the init commands each driver sends.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { DeviceStatus } from "../../types/devices.js";
import { ShureAxient } from "./shure-axient.js";
import { ShurePsm } from "./shure-psm.js";
import { ShureUlxd } from "./shure-ulxd.js";

type Inner = {
  onStatus(cb: (s: DeviceStatus) => void): void;
  initChannelStates(count: number): void;
  handleData(chunk: string): void;
  handleReport(channel: number, token: string, rest: string[]): void;
  onConnected(): void;
  send(cmd: string): void;
};

function drive(provider: object, ...frames: string[]): DeviceStatus[] {
  const seen: DeviceStatus[] = [];
  const inner = provider as Inner;
  inner.onStatus((s) => seen.push(s));
  inner.initChannelStates(4);
  for (const f of frames) inner.handleData(f);
  return seen;
}

function last(list: DeviceStatus[], channelId: string): DeviceStatus {
  const own = list.filter((s) => s.channelId === channelId);
  assert.ok(own.length > 0, `nothing emitted for channel ${channelId}`);
  return own[own.length - 1]!;
}

function initCommands(provider: object): string[] {
  const sent: string[] = [];
  const inner = provider as Inner;
  inner.send = (c) => void sent.push(c);
  inner.initChannelStates(2);
  inner.onConnected();
  return sent;
}

const LONG = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdef";

describe("the report skeleton, per driver", () => {
  it("CHAN_NAME is capped per model: PSM 8, Axient 31, ULX-D uncapped", () => {
    const frame = `< REP 1 CHAN_NAME {${LONG}} >`;
    assert.equal(last(drive(new ShurePsm(), frame), "1").name, LONG.slice(0, 8));
    assert.equal(last(drive(new ShureAxient(), frame), "1").name, LONG.slice(0, 31));
    assert.equal(last(drive(new ShureUlxd(), frame), "1").name, LONG);
  });

  it("an empty CHAN_NAME clears the name", () => {
    for (const p of [new ShurePsm(), new ShureAxient(), new ShureUlxd()]) {
      const s = last(drive(p, "< REP 1 CHAN_NAME {Lead} >", "< REP 1 CHAN_NAME {} >"), "1");
      assert.equal(s.name, undefined, p.id);
    }
  });

  it("a device-level report and a report for an unknown channel emit nothing", () => {
    for (const p of [new ShurePsm(), new ShureAxient(), new ShureUlxd()]) {
      const seen = drive(p);
      const before = seen.length;
      (p as unknown as Inner).handleReport(0, "BATT_BARS", ["005"]);
      (p as unknown as Inner).handleReport(99, "BATT_BARS", ["005"]);
      assert.equal(seen.length, before, p.id);
    }
  });

  it("an unrecognised token still emits the channel once", () => {
    for (const p of [new ShurePsm(), new ShureAxient(), new ShureUlxd()]) {
      const seen = drive(p, "< REP 1 NO_SUCH_FIELD 1 >");
      assert.equal(seen.filter((s) => s.channelId === "1").length, 1, p.id);
    }
  });

  it("a shared token reaches the common handler on every model", () => {
    for (const p of [new ShurePsm(), new ShureAxient(), new ShureUlxd()]) {
      assert.equal(last(drive(p, "< REP 1 FREQUENCY 518600 >"), "1").frequencyLabel !== undefined, true, p.id);
    }
  });

  it("ULX-D BATT_BARS: bars*20 only when BATT_CHARGE has not set a battery", () => {
    assert.equal(last(drive(new ShureUlxd(), "< REP 1 BATT_BARS 003 >"), "1").battery, 60);
    assert.equal(last(drive(new ShureUlxd(), "< REP 1 BATT_CHARGE 050 >", "< REP 1 BATT_BARS 005 >"), "1").battery, 50);
  });

  it("Axient BATT_BARS and TX_BATT_BARS agree, and keep a known battery", () => {
    for (const token of ["BATT_BARS", "TX_BATT_BARS"]) {
      assert.equal(last(drive(new ShureAxient(), `< REP 1 ${token} 002 >`), "1").battery, 40, token);
      const known = drive(new ShureAxient(), "< REP 1 TX_BATT_CHARGE_PERCENT 070 >", `< REP 1 ${token} 005 >`);
      assert.equal(last(known, "1").battery, 70, token);
      assert.equal(last(drive(new ShureAxient(), `< REP 1 ${token} 254 >`), "1").online, false, token);
    }
  });

  it("TX_TYPE: ULX-D only marks an absent TX offline; Axient marks a present one online", () => {
    const ulxdOffline = drive(new ShureUlxd(), "< REP 1 BATT_BARS 004 >", "< REP 1 TX_TYPE UNKN >");
    assert.equal(last(ulxdOffline, "1").online, false);
    const ulxdStays = drive(new ShureUlxd(), "< REP 1 BATT_BARS 254 >", "< REP 1 TX_MODEL AD2 >");
    assert.equal(last(ulxdStays, "1").online, false, "ULX-D must not flip online on a present TX_MODEL");
    const axient = drive(new ShureAxient(), "< REP 1 BATT_BARS 254 >", "< REP 1 TX_MODEL AD2 >");
    assert.equal(last(axient, "1").online, true);
    assert.equal(last(drive(new ShureAxient(), "< REP 1 TX_TYPE UNKNOWN >"), "1").online, false);
  });

  it("Axient TX_AVAILABLE decides online", () => {
    assert.equal(last(drive(new ShureAxient(), "< REP 1 TX_AVAILABLE HIGH >"), "1").online, true);
    assert.equal(last(drive(new ShureAxient(), "< REP 1 TX_AVAILABLE NONE >"), "1").online, false);
  });

  it("Axient unwraps a SLOT envelope; a bare SLOT with no field emits nothing", () => {
    assert.equal(last(drive(new ShureAxient(), "< REP 2 SLOT 1 CHAN_NAME {Pastor} >"), "2").name, "Pastor");
    assert.equal(last(drive(new ShureAxient(), "< REP 2 SLOT 1 TX_BATT_CHARGE_PERCENT 033 >"), "2").battery, 33);
    assert.equal(drive(new ShureAxient(), "< REP 2 SLOT 1 >").length, 0);
  });

  it("PSM RF_MUTE sets online, AUDIO_IN_LVL normalises over -67..0", () => {
    assert.equal(last(drive(new ShurePsm(), "< REP 1 RF_MUTE 1 >"), "1").online, false);
    assert.equal(last(drive(new ShurePsm(), "< REP 1 RF_MUTE 0 >"), "1").online, true);
    assert.equal(last(drive(new ShurePsm(), "< REP 1 AUDIO_IN_LVL -67 >"), "1").audioLevel, 0);
    assert.equal(last(drive(new ShurePsm(), "< REP 1 AUDIO_IN_LVL 0 >"), "1").audioLevel, 1);
    assert.equal(last(drive(new ShurePsm(), "< REP 1 AUDIO_IN_LVL -100 >"), "1").audioLevel, 0);
  });

  it("init commands: ULX-D and Axient GET 0 ALL then SET 0 METER_RATE; PSM asks per channel", () => {
    const rate = (p: object) => (p as unknown as { meterRateMs: number }).meterRateMs;
    for (const p of [new ShureUlxd(), new ShureAxient()]) {
      assert.deepEqual(initCommands(p), ["GET 0 ALL", `SET 0 METER_RATE ${rate(p)}`], p.id);
    }
    const psm = new ShurePsm();
    const sent = initCommands(psm);
    assert.equal(sent.length, 12);
    assert.deepEqual(sent.slice(0, 6), [
      "GET 1 CHAN_NAME",
      "GET 1 FREQUENCY",
      "GET 1 RF_MUTE",
      "GET 1 AUDIO_IN_LVL",
      "GET 1 RF_TX_LEVEL",
      `SET 1 METER_RATE ${rate(psm)}`,
    ]);
  });
});
