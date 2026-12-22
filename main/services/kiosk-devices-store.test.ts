import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, mock, test } from "node:test";

import {
  kioskDevicesStore, authorise, claim, release, touch, matchByMac, withoutTokens, pinSecret, recordScreen,
} from "./kiosk-devices-store.js";
import { configFilenames } from "./store-registry.js";
import type { BoundDevice } from "../types/kiosk.js";

// Binding a machine to a display. The rules worth pinning are the ones that
// decide what an operator loses when something goes wrong: whether a wrong token
// can be served a claimed screen, whether two machines can fight over one output,
// and whether a device probing every two seconds rewrites a config file at the
// same rate.

const dev = (over: Partial<BoundDevice> = {}): BoundDevice => ({
  id: "d1", token: "tok-1", outputId: "display-1", macs: ["aa:bb:cc:00:11:22"], ...over,
});

describe("the store declares itself", () => {
  test("it is config, so a binding survives a restore", () => {
    // Not cosmetic: a store that is not declared config is silently missing from
    // every backup, which this repo has been bitten by before.
    // Asserted through the registry, which is what config-snapshot actually
    // reads — a store that declares itself and is never registered would still
    // be missing from every backup.
    assert.ok(kioskDevicesStore, "the store must be imported for it to register");
    assert.ok(
      configFilenames().includes("kiosk-devices.json"),
      "kiosk-devices.json is not in the config snapshot, so bindings would not be backed up",
    );
  });
});

describe("authorising an enrolment", () => {
  const devices = [dev()];

  test("the right id and token is served its display", () => {
    assert.equal(authorise(devices, "d1", "tok-1")?.outputId, "display-1");
  });

  test("a WRONG token is a different device, not an error", () => {
    // THE security guard. A device id is self-asserted — anything on the LAN can
    // send one — so without this, claiming to be d1 is enough to be handed the
    // Left Mic Display's content.
    assert.equal(authorise(devices, "d1", "wrong"), null);
  });

  test("a MISSING token is refused too", () => {
    // The easy hole: treating "no token supplied" as "nothing to check".
    assert.equal(authorise(devices, "d1", undefined), null);
    assert.equal(authorise(devices, "d1", ""), null);
  });

  test("an unknown device is refused", () => {
    assert.equal(authorise(devices, "nobody", "tok-1"), null);
  });

  test("an UNPINNED device takes the first secret it presents", () => {
    const unpinned = [dev({ token: "" })];
    assert.equal(authorise(unpinned, "d1", "whatever-it-says")?.outputId, "display-1");
    const pinned = pinSecret(unpinned, "d1", "whatever-it-says");
    assert.equal(pinned[0].token, "whatever-it-says");
    // ...and from then on, only that one.
    assert.equal(authorise(pinned, "d1", "something-else"), null);
  });
});

describe("the secret is compared in constant time", () => {
  // How long a comparison takes cannot be measured reliably in a unit test, so
  // this runs the real path and watches what it hands to crypto.timingSafeEqual:
  // two equal-length digests. A bare `===` never calls it; timingSafeEqual on the
  // raw strings throws on a length mismatch, which is the case the second test
  // sends.
  const devices = [dev({ token: "tok-1" })];

  test("a right and a wrong secret are both judged by timingSafeEqual, over 32-byte digests", () => {
    const spy = mock.method(crypto, "timingSafeEqual");
    try {
      assert.equal(authorise(devices, "d1", "tok-1")?.outputId, "display-1");
      assert.equal(authorise(devices, "d1", "tok-2"), null);
      assert.deepEqual(
        spy.mock.calls.map((c) => [(c.arguments[0] as Buffer).length, (c.arguments[1] as Buffer).length]),
        [[32, 32], [32, 32]],
      );
    } finally {
      spy.mock.restore();
    }
  });

  test("a secret of a different length, or in other characters, is refused rather than thrown at", () => {
    for (const presented of ["t", "tok-1-and-then-some", "tök-1", "tok-1\u0000"]) {
      assert.equal(authorise(devices, "d1", presented), null, JSON.stringify(presented));
    }
  });
});

describe("what a client is allowed to see", () => {
  test("a listing never carries the token", () => {
    // THE guard. Reads on this server are deliberately open — it is a plain-HTTP
    // LAN appliance — so a listing that included the token would hand the secret
    // to anything that can GET, and the whole check becomes theatre.
    const listed = withoutTokens([dev(), dev({ id: "d2", token: "tok-2" })]);
    for (const d of listed) {
      assert.ok(!("token" in d), `${d.id} was listed with its token`);
    }
    assert.equal(JSON.stringify(listed).includes("tok-1"), false, "a token survived serialisation");
  });

  test("everything else survives, so the page still has what it needs", () => {
    const [d] = withoutTokens([dev({ hostname: "pi", ip: "1.2.3.4" })]);
    assert.equal(d.outputId, "display-1");
    assert.equal(d.hostname, "pi");
    assert.equal(d.ip, "1.2.3.4");
  });
});

describe("claiming", () => {
  test("binds to an existing output and pins the device's own secret", () => {
    const { devices } = claim([], "d9", "display-2", { hostname: "stage-pi-2", secret: "from-the-pi" });
    assert.equal(devices.length, 1);
    assert.equal(devices[0].outputId, "display-2");
    assert.equal(devices[0].token, "from-the-pi", "the device's secret was not pinned");
    assert.equal(devices[0].label, "stage-pi-2", "the hostname should name it until renamed");
  });

  test("claiming a device that has never enrolled leaves it UNPINNED", () => {
    // There is nowhere to send a server-issued token: the agent is a shell
    // script and a browser, and the claim happens in somebody else's browser.
    // So an unseen device is pinned by the first secret it presents.
    const { devices } = claim([], "never-seen", "display-2");
    assert.equal(devices[0].token, "");
  });

  test("claiming an output that already has a device MOVES the binding", () => {
    // Two machines fighting over one screen is not a state worth reaching.
    const before = [dev({ id: "old", outputId: "display-1" })];
    const { devices, displaced } = claim(before, "new", "display-1");
    assert.equal(displaced?.id, "old");
    assert.deepEqual(devices.map((d) => d.id), ["new"], "the old device is still bound");
  });

  test("re-claiming the same device keeps what is already pinned", () => {
    // Otherwise the agent currently showing that screen is locked out of it by an
    // operator adjusting the very binding it is serving.
    const before = [dev()];
    const { devices, token } = claim(before, "d1", "display-3", { secret: "a-different-one" });
    assert.equal(token, "tok-1");
    assert.equal(devices[0].outputId, "display-3");
  });

  test("a device can be moved to another output without losing its identity", () => {
    const { devices } = claim([dev({ macs: ["aa"], hostname: "pi" })], "d1", "display-9");
    assert.deepEqual(devices[0].macs, ["aa"]);
    assert.equal(devices[0].hostname, "pi");
  });
});

describe("releasing", () => {
  test("unbinds the device and leaves the output alone", () => {
    const after = release([dev(), dev({ id: "d2", outputId: "display-2" })], "d1");
    assert.deepEqual(after.map((d) => d.id), ["d2"]);
  });

  test("releasing something unknown changes nothing", () => {
    const before = [dev()];
    assert.equal(release(before, "nope"), before, "releasing nobody made a new array, which updateDevices reads as a change");
  });
});

describe("recording what a probe saw", () => {
  test("new hardware facts are stored", () => {
    const after = touch([dev()], "d1", { ip: "192.168.1.50", hostname: "pi-1", now: 1000 });
    assert.equal(after[0].ip, "192.168.1.50");
    assert.equal(after[0].hostname, "pi-1");
  });

  test("an unchanged probe returns the SAME array", () => {
    // THE churn guard. A device probes every two seconds; without this the config
    // file is rewritten every two seconds, forever, on every install.
    const before = [dev({ ip: "1.2.3.4", hostname: "pi", os: "Linux" })];
    const after = touch(before, "d1", { ip: "1.2.3.4", hostname: "pi", os: "Linux", now: 9999 });
    assert.equal(after, before, "an identical probe caused a write");
  });

  test("a probe with no MACs (an agent that cannot read them) keeps the stored ones", () => {
    const before = [dev({ macs: ["02:00:00:00:00:01"] })];
    assert.equal(touch(before, "d1", { macs: [], now: 1 }), before, "an empty MAC list overwrote the stored hints");
  });

  test("a re-claim from a probe with no MACs keeps the stored ones", () => {
    const { devices } = claim([dev({ macs: ["02:00:00:00:00:01"] })], "d1", "display-1", { macs: [] });
    assert.deepEqual(devices[0].macs, ["02:00:00:00:00:01"], "an empty MAC list overwrote the stored hints");
  });

  test("a device we do not know is not added by a probe", () => {
    // Probes do not create bindings. Claiming does.
    const before = [dev()];
    assert.equal(touch(before, "stranger", { now: 1 }), before);
  });
});

describe("recognising the same hardware coming back", () => {
  const devices = [
    dev({ id: "left", outputId: "display-1", macs: ["3c:52:82:0d:11:af"] }),
    dev({ id: "right", outputId: "display-2", macs: ["b8:27:eb:07:f9:31"] }),
  ];

  test("a MAC match finds the device that used to be that box", () => {
    assert.deepEqual(matchByMac(devices, ["3c:52:82:0d:11:af"]).map((d) => d.id), ["left"]);
  });

  test("case does not matter", () => {
    assert.deepEqual(matchByMac(devices, ["3C:52:82:0D:11:AF"]).map((d) => d.id), ["left"]);
  });

  test("no MACs matches nothing rather than everything", () => {
    assert.deepEqual(matchByMac(devices, []), []);
  });

  test("a device with NO recorded MACs is never a match", () => {
    // The plausible bug, and the reason the test above is not enough on its own:
    // written with `.every()` instead of `.some()`, a device whose macs array is
    // empty matches ANY probe — vacuous truth — and the app offers to re-bind a
    // brand new screen to one it has never been.
    const withUnknown = [...devices, dev({ id: "never-seen", outputId: "display-3", macs: [] })];
    const hits = matchByMac(withUnknown, ["3c:52:82:0d:11:af"]).map((d) => d.id);
    assert.deepEqual(hits, ["left"], "a device with no known MACs was offered as a match");
  });

  test("an unknown MAC matches nothing", () => {
    assert.deepEqual(matchByMac(devices, ["00:00:00:00:00:00"]), []);
  });
});

describe("what a claim carries across", () => {
  test("the screen size the device reported while unclaimed survives the claim", () => {
    // Otherwise the card is blank until the display next sends a heartbeat, and
    // the operator sets a screen up looking at nothing where a size should be.
    const { devices } = claim([], "d1", "display-9", {
      hostname: "bench-pi",
      screen: { w: 1280, h: 720, dpr: 1.5, mode: "1920x1080" },
    });
    assert.deepEqual(devices[0].screen, { w: 1280, h: 720, dpr: 1.5, mode: "1920x1080" });
  });

  test("re-claiming without a fresh size keeps the one already known", () => {
    // A hardware swap onto an existing screen re-runs claim() from a page that
    // may have no seen-record to hand. Wiping the size would be a silent loss.
    const first = claim([], "d1", "display-9", { screen: { w: 1920, h: 1080 } }).devices;
    const again = claim(first, "d1", "display-2", { hostname: "renamed" }).devices;
    assert.deepEqual(again[0].screen, { w: 1920, h: 1080 });
  });
});

// Only the machine bound to a screen may say how big that screen is.
describe("who may report a screen's size", () => {
  test("a size from the bound device is recorded", () => {
    const bound = claim([], "d1", "display-3", {}).devices;
    const next = recordScreen(bound, "display-3", { w: 1920, h: 1080 });
    assert.deepEqual(next[0].screen, { w: 1920, h: 1080 });
  });

  test("recordScreen returns the same array when nothing changed", () => {
    // The identity IS the change signal that updateDevices broadcasts on, and
    // the reason a heartbeat every twenty seconds is not a disk write every
    // twenty seconds.
    const bound = recordScreen(claim([], "d1", "display-3", {}).devices, "display-3", { w: 1920, h: 1080 });
    assert.equal(recordScreen(bound, "display-3", { w: 1920, h: 1080 }), bound);
  });

  test("a size for an output with no bound device changes nothing", () => {
    const bound = claim([], "d1", "display-3", {}).devices;
    assert.equal(recordScreen(bound, "display-9", { w: 800, h: 600 }), bound);
  });
});

describe("an output of a helper Mac", () => {
  const output = { kind: "decklink" as const, name: "SDI 1 · Card A", port: "SDI 1", modes: ["1080p59.94"] };

  test("claiming keeps which output it is, so the bound screen can say", () => {
    const { devices } = claim([], "mac1.sdi-1", "display-1", { output, hostname: "booth-mini" });
    assert.deepEqual(devices[0].output, output);
  });

  test("a re-claim without the output keeps the one already stored", () => {
    const first = claim([], "mac1.sdi-1", "display-1", { output }).devices;
    const again = claim(first, "mac1.sdi-1", "display-2", {}).devices;
    assert.deepEqual(again[0].output, output);
  });

  test("a card reporting different modes is recorded", () => {
    const stored = [dev({ id: "mac1.sdi-1", output })];
    const next = touch(stored, "mac1.sdi-1", { output: { ...output, modes: ["1080p59.94", "720p50"] }, now: 1 });
    assert.notEqual(next, stored, "new modes were not recorded");
    assert.deepEqual(next[0].output?.modes, ["1080p59.94", "720p50"]);
  });

  test("the same output again is not a write", () => {
    const stored = [dev({ id: "mac1.sdi-1", output })];
    assert.equal(touch(stored, "mac1.sdi-1", { output: { ...output, modes: [...output.modes] }, now: 1 }), stored);
  });

  test("a probe without an output leaves the stored one alone", () => {
    const stored = [dev({ id: "mac1.sdi-1", output })];
    assert.equal(touch(stored, "mac1.sdi-1", { now: 1 }), stored);
    assert.deepEqual(touch(stored, "mac1.sdi-1", { hostname: "renamed", now: 1 })[0].output, output);
  });
});
