// capacity.ts — who may hold a socket open.
//
// The cases are the ones a real deploy met: one script holding every slot, a phone
// that slept without closing, a church whose whole building is one address. The
// object's use of the policy (what it reads, what it closes) is shown in workerd.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { DEFAULT_LIMITS, addressKey, admit, limitsFrom, type Held, type Limits } from "./capacity.js";

const NOW = 1_000_000;
const LIMITS: Limits = { max: 6, perAddress: 3, idleAfterMs: 90_000 };
/** A socket last heard `agoMs` ago. */
const heard = (address: string | null, agoMs = 1000): Held => ({ address, lastHeardAt: NOW - agoMs });
const stale = (address: string | null): Held => heard(address, LIMITS.idleAfterMs + 1);
const times = (n: number, make: (i: number) => Held): Held[] => Array.from({ length: n }, (_, i) => make(i));

describe("admit", () => {
  test("lets a socket in when there is room, and closes nothing", () => {
    assert.deepEqual(admit([], "192.0.2.1", NOW, LIMITS), { admit: true, evict: [] });
    assert.deepEqual(admit([heard("192.0.2.1"), heard("192.0.2.2")], "192.0.2.1", NOW, LIMITS), { admit: true, evict: [] });
  });

  test("closes no idle socket while there is room: idle is only ever a reason to make room", () => {
    assert.deepEqual(admit([stale("192.0.2.1"), stale("192.0.2.2")], "192.0.2.3", NOW, LIMITS), { admit: true, evict: [] });
  });

  test("an address at its share is turned away, and another address is not", () => {
    const held = times(LIMITS.perAddress, () => heard("192.0.2.1"));
    assert.deepEqual(admit(held, "192.0.2.1", NOW, LIMITS), { admit: false, why: "address" });
    assert.deepEqual(admit(held, "192.0.2.2", NOW, LIMITS), { admit: true, evict: [] });
  });

  test("an address at its share has its own idle sockets closed to make room, and only its own", () => {
    const held = [heard("192.0.2.1"), stale("192.0.2.1"), heard("192.0.2.1"), stale("192.0.2.2")];
    assert.deepEqual(admit(held, "192.0.2.1", NOW, LIMITS), { admit: true, evict: [1] });
  });

  test("an address whose sockets are all in use is turned away without closing any", () => {
    const held = [stale("192.0.2.2"), heard("192.0.2.1"), heard("192.0.2.1"), heard("192.0.2.1")];
    assert.deepEqual(admit(held, "192.0.2.1", NOW, LIMITS), { admit: false, why: "address" });
  });

  test("a full page turns away the next when no socket is idle", () => {
    const held = times(LIMITS.max, (i) => heard(`198.51.100.${i + 1}`));
    assert.deepEqual(admit(held, "192.0.2.7", NOW, LIMITS), { admit: false, why: "full" });
  });

  test("a full page closes its idle sockets, and only those, to let one in", () => {
    const held = [heard("192.0.2.1"), stale("192.0.2.2"), heard("192.0.2.3"), stale("192.0.2.4"), heard("192.0.2.5"), stale("192.0.2.6")];
    assert.deepEqual(admit(held, "192.0.2.7", NOW, LIMITS), { admit: true, evict: [1, 3, 5] });
  });

  test("a socket that was heard exactly the idle time ago is not yet idle", () => {
    const held = times(LIMITS.max, (i) => heard(`198.51.100.${i + 1}`, LIMITS.idleAfterMs));
    assert.deepEqual(admit(held, "192.0.2.7", NOW, LIMITS), { admit: false, why: "full" });
    const past = times(LIMITS.max, (i) => heard(`198.51.100.${i + 1}`, LIMITS.idleAfterMs + 1));
    assert.equal(admit(past, "192.0.2.7", NOW, LIMITS).admit, true);
  });

  test("one script holding every slot, silently, is what the share is for", () => {
    // Six slots, one address, the share is three: the script never gets the other three.
    const script = times(LIMITS.perAddress, () => heard("203.0.113.2"));
    assert.equal(admit(script, "203.0.113.2", NOW, LIMITS).admit, false);
    assert.equal(admit(script, "203.0.113.1", NOW, LIMITS).admit, true);
  });

  test("a client with no address is one address among the rest, held to the same share", () => {
    const held = times(LIMITS.perAddress, () => heard(null));
    assert.deepEqual(admit(held, null, NOW, LIMITS), { admit: false, why: "address" });
    assert.deepEqual(admit(held, "192.0.2.1", NOW, LIMITS), { admit: true, evict: [] });
  });

  test("a socket turned away for its address closes nothing on its behalf", () => {
    // Full page, an address at its share, and idle sockets elsewhere: the answer is no, and the idle ones stay until a socket is admitted.
    const held = [heard("192.0.2.1"), heard("192.0.2.1"), heard("192.0.2.1"), stale("192.0.2.2"), stale("192.0.2.3"), stale("192.0.2.4")];
    assert.deepEqual(admit(held, "192.0.2.1", NOW, LIMITS), { admit: false, why: "address" });
  });

  test("the defaults are 500 sockets, 25 to an address, and three missed pings", () => {
    assert.deepEqual(DEFAULT_LIMITS, { max: 500, perAddress: 25, idleAfterMs: 90_000 });
    const held = times(24, () => heard("203.0.113.1"));
    assert.equal(admit(held, "203.0.113.1", NOW).admit, true);
    assert.equal(admit([...held, heard("203.0.113.1")], "203.0.113.1", NOW).admit, false);
  });
});

describe("an address's share is its network's", () => {
  test("26 addresses in one IPv6 /64 are one network: the 26th is refused, and one in another /64 is let in", () => {
    // One subscriber holds a whole /64 and can open each socket from a new address in it.
    const held = times(DEFAULT_LIMITS.perAddress, (i) => heard(`2001:db8:0:0::${(i + 1).toString(16)}`));
    assert.deepEqual(admit(held, "2001:db8:0:0::ff", NOW), { admit: false, why: "address" });
    assert.deepEqual(admit(held, "2001:db8:0:1::ff", NOW), { admit: true, evict: [] });
  });

  test("IPv4 is held by the address, not its neighbours", () => {
    const held = times(DEFAULT_LIMITS.perAddress, () => heard("192.0.2.1"));
    assert.deepEqual(admit(held, "192.0.2.1", NOW), { admit: false, why: "address" });
    assert.deepEqual(admit(held, "192.0.2.2", NOW), { admit: true, evict: [] });
  });

  test("an IPv4-mapped IPv6 address shares the IPv4 address's share", () => {
    const held = times(DEFAULT_LIMITS.perAddress, () => heard("192.0.2.1"));
    assert.deepEqual(admit(held, "::ffff:192.0.2.1", NOW), { admit: false, why: "address" });
    assert.deepEqual(admit(held, "::FFFF:c000:0201", NOW), { admit: false, why: "address" });
  });

  test("the network of an address, whichever way it is written", () => {
    const cases: [string | null, string | null][] = [
      ["192.0.2.1", "192.0.2.1"],
      [" 192.0.2.1 ", "192.0.2.1"],
      ["2001:db8::1", "2001:db8:0:0::/64"],
      ["2001:0DB8:0000:0000:ffff:1:2:3", "2001:db8:0:0::/64"],
      ["2001:db8:0:0:0:0:0:1", "2001:db8:0:0::/64"],
      ["2001:db8:a:b::", "2001:db8:a:b::/64"],
      ["fe80::1%eth0", "fe80:0:0:0::/64"],
      ["::1", "0:0:0:0::/64"],
      ["::", "0:0:0:0::/64"],
      ["::ffff:192.0.2.1", "192.0.2.1"],
      ["::ffff:c000:201", "192.0.2.1"],
      ["0:0:0:0:0:ffff:192.0.2.1", "192.0.2.1"],
      ["64:ff9b::192.0.2.1", "64:ff9b:0:0::/64"],
      [null, null],
      ["", null],
      ["unknown", null],
      ["192.0.2", null],
      ["192.0.2.256", null],
      ["192.0.2.01", null],
      ["1::2::3", null],
      ["1:2:3:4:5:6:7:8:9", null],
      ["1:2:3:4:5:6:7", null],
      ["1:2:3:4:5:6:7:8::", null],
      ["12345::1", null],
      [":1:2:3:4:5:6:7", null],
      ["::ffff:192.0.2.300", null],
      ["2001:db8::" + "0".repeat(80), null],
    ];
    for (const [address, key] of cases) assert.equal(addressKey(address), key, JSON.stringify(address));
  });

  test("garbage and a missing address share one share, so neither can be rotated", () => {
    const held = [...times(2, () => heard(null)), heard("not an address")];
    assert.deepEqual(admit(held, "also not one", NOW, LIMITS), { admit: false, why: "address" });
  });
});

describe("limitsFrom", () => {
  test("is the defaults for a deploy that sets nothing", () => {
    assert.deepEqual(limitsFrom({}), DEFAULT_LIMITS);
  });

  test("takes a whole number of at least one, as text or a number", () => {
    assert.deepEqual(limitsFrom({ MAX_VIEWERS: "6", MAX_VIEWERS_PER_ADDRESS: 3, VIEWER_IDLE_MS: "2500" }), { max: 6, perAddress: 3, idleAfterMs: 2500 });
  });

  test("ignores anything else, a variable at a time", () => {
    for (const bad of ["", "0", "-1", "1.5", "six", " 6", "6 ", "1e3", 0, -1, 1.5, Number.NaN, null, undefined, {}, [], true]) {
      assert.deepEqual(limitsFrom({ MAX_VIEWERS: bad, MAX_VIEWERS_PER_ADDRESS: bad, VIEWER_IDLE_MS: bad }), DEFAULT_LIMITS, JSON.stringify(bad));
    }
    assert.deepEqual(limitsFrom({ MAX_VIEWERS: "nine", MAX_VIEWERS_PER_ADDRESS: "40" }), { ...DEFAULT_LIMITS, perAddress: 40 });
  });
});
