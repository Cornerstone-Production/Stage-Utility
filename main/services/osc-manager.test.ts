// The OSC manager: which target a packet is attributed to, how much of the
// message survives being stored, and which targets send() reaches.
//
// Drives the REAL receive path — the same method the UDP socket's "message"
// handler calls — with a stubbed DNS lookup. No target carries a subscribe
// address, so no keepalive goes out. The only packets put on a wire go to
// 127.0.0.1, to sockets this process bound on ports the OS handed out.

import assert from "node:assert/strict";
import { describe, test, before, beforeEach, after } from "node:test";
import * as dgram from "node:dgram";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { addBroadcastListener } from "./broadcaster.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-osc-manager-", { home: true });

const { oscManager, oscDeps } = await import("./osc-manager.js");
const { decodePacket, encodeMessage } = await import("./osc-codec.js");
const { oscStore } = await import("./osc-store.js");
const { settingsStore } = await import("./settings-store.js");
const { configSnapshot } = await import("./config-snapshot.js");
// A restore that lands holds its lock until the process exits; each test starts with none.
beforeEach(() => configSnapshot.resetRestoreLockForTests());


const BY_IP = "11111111-1111-4111-8111-111111111111";
const BY_NAME = "22222222-2222-4222-8222-222222222222";
const IP_HOST = "192.0.2.10"; // TEST-NET-1, RFC 5737 — routable nowhere
const NAME_HOST = "console.invalid"; // .invalid never resolves, RFC 2606
const NAME_IP = "192.0.2.20";

/** No subscribe address on either target, so reapply() starts no keepalive and
 *  the manager sends nothing. */
const TARGETS = [
  { id: BY_IP, name: "Desk by address", enabled: true, config: { host: IP_HOST, port: 8000 } },
  { id: BY_NAME, name: "Desk by name", enabled: true, config: { host: NAME_HOST, port: 8000 } },
];

/** The resolve pass is a background refresh nothing in the server waits for, so
 *  the manager hands it out (whenResolved) rather than the test guessing how
 *  many milliseconds an async DNS chain takes — which on a loaded machine is
 *  how a guard becomes a coin toss. It flaked exactly that way before this. */
const settle = () => oscManager.whenResolved();

/** The feedback port for this run. NEVER 9000: that is the default a real
 *  instance on this machine is already listening on, and stealing it — or
 *  failing to and then testing a manager with no socket — is not this test's
 *  business. Bound via bindEphemeralFeedbackPort(), which asks the OS for a
 *  free one and reads back the real bound port from the socket itself —
 *  never a probe-bind-close-then-reuse dance, which races against every
 *  other test file doing the same thing in parallel under CI. */
let PORT = 0;

before(async () => {
  PORT = await oscManager.bindEphemeralFeedbackPort();
  oscDeps.lookup = async (hostname) => {
    if (hostname === NAME_HOST) return [NAME_IP];
    throw new Error(`unexpected lookup of ${hostname}`);
  };
});

after(() => {
  oscManager.stop();
});

/** Make the manager's list exactly `list`, through its own edits, and wait for
 *  the resolve pass that follows. */
async function setTargets(list: typeof TARGETS): Promise<void> {
  for (const t of oscManager.listTargets()) await oscManager.removeTarget({ id: t.id });
  await oscManager.importTargets(list);
  await settle();
}

/** Some tests change the list (one removes a target, others replace it), and
 *  every test below starts from the canonical two. Each uses its own address, so
 *  stored values do not collide. */
beforeEach(() => setTargets(TARGETS));

const values = () => oscManager.getFeedback().values;

describe("a send with an argument that cannot be encoded", () => {
  test("rejects, so the route replies with the reason and nothing goes out", async () => {
    await assert.rejects(oscManager.send(BY_IP, "/ch/01/mix/fader", [{ type: "i", value: 2 ** 31 }]), /OSC argument 1 \(i\)/);
  });
});

describe("a keepalive that cannot be sent", () => {
  const DOWN = "33333333-3333-4333-8333-333333333333";
  const flush = async () => {
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  };

  test("marks the target down, says so once per outage, and brings it back on the next success", async (t) => {
    const warned = captureConsole(t, "warn");
    const logged = captureConsole(t, "log");
    (oscManager as unknown as { ensureSendSocket: () => void }).ensureSendSocket();
    const sock = (oscManager as unknown as { sendSocket: dgram.Socket }).sendSocket;
    let failing = true;
    t.mock.method(sock, "send", ((_buf: Buffer, _port: number, _host: string, cb: (err: Error | null) => void) => {
      cb(failing ? new Error("send ENETUNREACH") : null);
    }) as never);
    await setTargets([{ id: DOWN, name: "Keepalive desk", enabled: true, config: { host: IP_HOST, port: 8000, subscribeAddress: "/xremote", subscribeIntervalSec: 1 } }] as never);
    await flush();
    const state = () => oscManager.listTargets().find((x) => x.id === DOWN);
    assert.equal(state()?.connection, "error", "a dead target still reads connected");
    assert.match(state()?.message ?? "", /keepalive could not be sent.*ENETUNREACH/);
    const said = () => warned.filter((l) => l.startsWith("[osc]") && l.includes("Keepalive desk") && l.includes("is down")).length;
    assert.equal(said(), 1, warned.join("|"));

    // An edit re-fires the keepalive: the outage is neither hidden nor said again.
    oscManager.reapply();
    await flush();
    assert.equal(state()?.connection, "error", "a reapply painted connected over the outage");
    assert.equal(said(), 1, "the outage was said again");

    failing = false;
    oscManager.reapply();
    await flush();
    assert.equal(state()?.connection, "connected");
    assert.equal(state()?.message, null);
    assert.ok(logged.some((l) => l.startsWith("[osc]") && l.includes("Keepalive desk") && l.includes("reachable again")), logged.join("|"));
  });
});

// A subscribe address saved before the codec refused one past 256 characters:
// encoding it threw inside fire(), synchronously, so oscManager.init() threw at
// boot and integration-manager, which awaits it with RossTalk, SenSource and TSL
// after it, started none of them.
describe("a stored subscribe address the codec will not encode", () => {
  test("marks only that target down, says so once, and init() still finishes", async (t) => {
    const warned = captureConsole(t, "warn");
    captureConsole(t, "log");
    const LONG = "44444444-4444-4444-8444-444444444444";
    const FINE = "55555555-5555-4555-8555-555555555555";
    (oscManager as unknown as { ensureSendSocket: () => void }).ensureSendSocket();
    const sock = (oscManager as unknown as { sendSocket: dgram.Socket }).sendSocket;
    t.mock.method(sock, "send", ((_buf: Buffer, _port: number, _host: string, cb: (err: Error | null) => void) => cb(null)) as never);
    await fs.writeFile(path.join(TMP, "osc-targets.json"), JSON.stringify([
      { id: LONG, name: "Long address", enabled: true, offMeansOff: true, config: { host: IP_HOST, port: 8000, subscribeAddress: `/${"x".repeat(300)}`, subscribeIntervalSec: 1 } },
      { id: FINE, name: "Fine address", enabled: true, offMeansOff: true, config: { host: IP_HOST, port: 8001, subscribeAddress: "/xremote", subscribeIntervalSec: 1 } },
    ]), "utf8");
    await settingsStore.patch({ oscFeedbackPort: PORT });
    await oscStore.reload();
    await oscManager.init();
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    const state = (id: string) => oscManager.listTargets().find((x) => x.id === id);
    assert.equal(state(FINE)?.connection, "connected", "the other target's keepalive did not go out");
    assert.equal(state(LONG)?.connection, "error", "a target whose keepalive cannot be built reads connected");
    assert.match(state(LONG)?.message ?? "", /OSC address is at most 256 characters/);
    assert.equal(warned.filter((l) => l.startsWith("[osc]") && l.includes("Long address") && l.includes("is down")).length, 1, warned.join("|"));
    await oscManager.whenListening();
  });
});

describe("the feedback map is bounded", () => {
  const held = () => Object.keys(values()).length;
  const CAP = 4096;

  test("a sender inventing addresses stops growing it at the cap, said once; held keys keep updating", async (t) => {
    const warned = captureConsole(t, "warn");
    const map = (oscManager as unknown as { feedback: Map<string, unknown> }).feedback;
    t.after(() => map.clear());
    map.clear();
    const stranger = "192.0.2.91";
    oscManager.receive(encodeMessage("/held", [{ type: "i", value: 1 }]), stranger);
    for (let i = 0; i < CAP + 500; i++) oscManager.receive(encodeMessage(`/invented/${i}`, [{ type: "i", value: i }]), stranger);
    assert.equal(held(), CAP, "the map did not stop at its cap");
    assert.equal(warned.filter((l) => l.startsWith("[osc]") && l.includes("feedback map holds")).length, 1, warned.join("|"));
    oscManager.receive(encodeMessage("/held", [{ type: "i", value: 2 }]), stranger);
    assert.equal(values()["*::/held"], 2, "a key already held stopped updating at the cap");
    assert.equal(values()[`*::/invented/${CAP + 400}`], undefined, "a new key was stored past the cap");
  });
});

describe("a packet that will not decode", () => {
  test("is named once per sender on [osc], not once per packet", (t) => {
    const warned = captureConsole(t, "warn");
    const whole = encodeMessage("/x", [{ type: "i", value: 1 }]);
    const truncated = whole.subarray(0, whole.length - 2);
    for (let i = 0; i < 5; i++) oscManager.receive(truncated, "192.0.2.77");
    oscManager.receive(truncated, "192.0.2.78");
    const lines = warned.filter((l) => l.startsWith("[osc]") && l.includes("would not decode"));
    assert.equal(lines.length, 2, warned.join("|"));
    assert.ok(lines[0].includes("192.0.2.77") && lines[1].includes("192.0.2.78"), lines.join("|"));
  });
});

describe("which target a packet is attributed to", () => {
  test("an IP-configured target keeps its own key", () => {
    oscManager.receive(encodeMessage("/ch/01/mix/on", [{ type: "i", value: 1 }]), IP_HOST);
    assert.equal(values()[`${BY_IP}::/ch/01/mix/on`], 1);
    assert.equal(values()["*::/ch/01/mix/on"], 1);
  });

  test("a HOSTNAME-configured target's values land under its own key too", () => {
    // THE GUARD. The sender used to be matched on `config.host === sourceIp`
    // alone, so "console.invalid" never equalled "192.0.2.20" and everything
    // that target sent was filed under the wildcard — indistinguishable from
    // every other sender on the network, and unusable as a rule's target.
    oscManager.receive(encodeMessage("/record", [{ type: "f", value: 1 }]), NAME_IP);
    const v = values();
    assert.equal(
      v[`${BY_NAME}::/record`],
      1,
      "a target configured by hostname must resolve to its own id, not fall back to the wildcard",
    );
    assert.equal(v["*::/record"], 1, "the wildcard key stays, so an existing binding still matches");
  });

  test("an unknown sender is still filed under the wildcard alone", () => {
    oscManager.receive(encodeMessage("/foo", [{ type: "i", value: 7 }]), "192.0.2.99");
    const keys = Object.keys(values()).filter((k) => k.endsWith("::/foo"));
    assert.deepEqual(keys, ["*::/foo"]);
  });

  test("a hostname that does not resolve costs the other targets nothing", async () => {
    // One unresolvable target must not abort the pass — the IP-configured one
    // does not go through DNS at all, and a second named one would still be
    // resolved.
    oscDeps.lookup = async (hostname) => {
      if (hostname === NAME_HOST) throw new Error("EAI_AGAIN");
      return [];
    };
    await setTargets(TARGETS);
    oscManager.receive(encodeMessage("/ch/01/mix/on", [{ type: "i", value: 1 }]), IP_HOST);
    assert.equal(values()[`${BY_IP}::/ch/01/mix/on`], 1);
    // Restore for the rest of the file.
    oscDeps.lookup = async (hostname) => (hostname === NAME_HOST ? [NAME_IP] : []);
  });
});

describe("two targets on one address", () => {
  test("only the first is attributed, and the operator is told", async (t) => {
    // A packet carries a source ADDRESS and no port, so an X32 entry for
    // sending and a second entry for its /xremote subscribe are the same sender
    // as far as this can tell. A layout button survives on the wildcard; a rule
    // scoped to the second target builds a key nothing ever writes and fires
    // never. Silently, before this.
    const SHARED = "192.0.2.50";
    const A = "aaaaaaaa-0000-4000-8000-000000000001";
    const B = "bbbbbbbb-0000-4000-8000-000000000002";
    const warnings = captureConsole(t, "warn");
    await setTargets([
      { id: A, name: "Desk send", enabled: true, config: { host: SHARED, port: 10023 } },
      { id: B, name: "Desk subscribe", enabled: true, config: { host: SHARED, port: 10024 } },
    ]);
    oscManager.receive(encodeMessage("/shared", [{ type: "i", value: 1 }]), SHARED);
    const keys = Object.keys(values()).filter((k) => k.endsWith("::/shared")).sort();
    assert.deepEqual(keys, [`${A}::/shared`, "*::/shared"].sort(), "the FIRST target wins the key");
    assert.ok(
      warnings.some((w) => w.includes(SHARED) && w.includes("Desk send") && w.includes("Desk subscribe")),
      "nothing warned that two enabled targets share an address — a rule scoped to the second " +
        `would fire never, silently. Warnings seen: ${JSON.stringify(warnings)}`,
    );
  });

  test("two NAMES resolving to one address break the tie the same way", async (t) => {
    // The literal lookup is a `find` (first wins) and the resolved map was a
    // `set` (last wins). Two targets on one box would be attributed to
    // DIFFERENT ones depending on whether the operator typed an address or a
    // name — same config, opposite answer, nothing saying so.
    const A = "cccccccc-0000-4000-8000-000000000003";
    const B = "dddddddd-0000-4000-8000-000000000004";
    const ONE_IP = "192.0.2.60";
    captureConsole(t, "warn");
    try {
      oscDeps.lookup = async () => [ONE_IP];
      await setTargets([
        { id: A, name: "By name one", enabled: true, config: { host: "one.invalid", port: 10023 } },
        { id: B, name: "By name two", enabled: true, config: { host: "two.invalid", port: 10024 } },
      ]);
      oscManager.receive(encodeMessage("/tie", [{ type: "i", value: 1 }]), ONE_IP);
      assert.equal(
        values()[`${A}::/tie`],
        1,
        "the FIRST configured target must win, exactly as the literal-address lookup does",
      );
      assert.equal(values()[`${B}::/tie`], undefined);
    } finally {
      oscDeps.lookup = async (hostname) => (hostname === NAME_HOST ? [NAME_IP] : []);
    }
  });
});

describe("how much of a message is stored", () => {
  test("a single-argument message lands exactly where it always did", () => {
    // The one thing neither fix may change: this is every osc-button binding in
    // use today. `targetId::address`, no suffix.
    oscManager.receive(encodeMessage("/ch/01/mix/fader", [{ type: "f", value: 0.75 }]), IP_HOST);
    const v = values();
    assert.equal(Math.round((v[`${BY_IP}::/ch/01/mix/fader`] as number) * 100), 75);
    assert.equal(v[`${BY_IP}::/ch/01/mix/fader#1`], undefined, "one argument must not invent a second key");
  });

  test("a zero-argument message is still a bang", () => {
    oscManager.receive(encodeMessage("/go", []), IP_HOST);
    assert.equal(values()[`${BY_IP}::/go`], true);
  });

  test("the SECOND argument survives", () => {
    // THE GUARD. A console replying with a channel number and a value used to be
    // truncated to the channel number, so the value — the only interesting half
    // — was thrown away before anything could read it.
    oscManager.receive(
      encodeMessage("/fader", [{ type: "i", value: 3 }, { type: "f", value: 0.5 }]),
      IP_HOST,
    );
    const v = values();
    assert.equal(v[`${BY_IP}::/fader`], 3, "argument 0 keeps the bare key");
    assert.equal(v[`${BY_IP}::/fader#1`], 0.5, "argument 1 was dropped — a multi-argument reply is truncated");
    assert.equal(v["*::/fader#1"], 0.5, "the wildcard carries the extra arguments too");
  });

  test("a shorter later message clears the arguments the longer one left", () => {
    oscManager.receive(
      encodeMessage("/x", [{ type: "i", value: 1 }, { type: "i", value: 2 }, { type: "i", value: 3 }]),
      IP_HOST,
    );
    assert.equal(values()[`${BY_IP}::/x#2`], 3);
    oscManager.receive(encodeMessage("/x", [{ type: "i", value: 9 }]), IP_HOST);
    const v = values();
    assert.equal(v[`${BY_IP}::/x`], 9);
    assert.equal(v[`${BY_IP}::/x#1`], undefined, "a stale argument would be read as current by a rule");
    assert.equal(v[`${BY_IP}::/x#2`], undefined);
  });

  test("no more than eight arguments are kept", () => {
    const args = Array.from({ length: 12 }, (_, i) => ({ type: "i" as const, value: i }));
    oscManager.receive(encodeMessage("/long", args), IP_HOST);
    const v = values();
    assert.equal(v[`${BY_IP}::/long#7`], 7);
    assert.equal(v[`${BY_IP}::/long#8`], undefined, "the cap is eight arguments, index 0 through 7");
  });

  test("a bundle's messages are each stored whole", () => {
    // Bundles are how an X32 answers /xremote, and each message inside one gets
    // the same treatment.
    const inner = [
      encodeMessage("/a", [{ type: "i", value: 1 }, { type: "s", value: "on" }]),
      encodeMessage("/b", [{ type: "i", value: 2 }]),
    ];
    const parts: Buffer[] = [Buffer.from("#bundle\0", "ascii"), Buffer.alloc(8)];
    for (const m of inner) {
      const size = Buffer.alloc(4);
      size.writeInt32BE(m.length, 0);
      parts.push(size, m);
    }
    oscManager.receive(Buffer.concat(parts), IP_HOST);
    const v = values();
    assert.equal(v[`${BY_IP}::/a`], 1);
    assert.equal(v[`${BY_IP}::/a#1`], "on");
    assert.equal(v[`${BY_IP}::/b`], 2);
  });

  test("a removed target takes its extra-argument keys with it", async () => {
    oscManager.receive(
      encodeMessage("/gone", [{ type: "i", value: 1 }, { type: "i", value: 2 }]),
      IP_HOST,
    );
    assert.equal(values()[`${BY_IP}::/gone#1`], 2);
    await oscManager.removeTarget({ id: BY_IP });
    await settle();
    assert.deepEqual(
      Object.keys(values()).filter((k) => k.startsWith(`${BY_IP}::`)),
      [],
      "removing a target must not leave its values behind under a suffixed key",
    );
  });
});

describe("the ephemeral feedback bind test seam", () => {
  test("bindEphemeralFeedbackPort returns the port the socket actually bound, not 0", async () => {
    const port = await oscManager.bindEphemeralFeedbackPort();
    assert.ok(port > 0 && port <= 65535, `expected a real bound port, got ${port}`);
    assert.equal(oscManager.getFeedbackPort(), port, "getFeedbackPort must agree with what the bind returned");
    // Restore the port every other test in this file expects to be live.
    await oscManager.setFeedbackPort(PORT);
    await oscManager.whenListening();
  });
  // The race this seam removes only shows up across two SEPARATE processes
  // racing the same probe-bind-close-then-reuse gap under CI's parallel
  // workers — nothing a single-process unit test can force deterministically,
  // so it is not asserted here. What this test proves instead: the seam hands
  // back a real, currently-bound port and nothing routes around it back to
  // the old pattern (see the commit body for the grep that confirms the old
  // pattern is gone from every test file).
});

describe("a feedback bind failure reaches the operator, not just the log", () => {
  test("EADDRINUSE flips every enabled target to error, and sending is unaffected", async () => {
    await oscManager.whenListening(); // start from a settled, known-healthy bind
    assert.deepEqual(
      oscManager.listTargets().map((t) => t.connection),
      ["connected", "connected"],
      "both canonical targets must be healthy before this test breaks anything",
    );

    // Occupy a real port so setFeedbackPort's bind hits a genuine EADDRINUSE —
    // the same error dgram reports on the wire, not a stubbed one.
    const squatter = dgram.createSocket("udp4");
    const busyPort = await new Promise<number>((resolve) => {
      squatter.bind(0, "127.0.0.1", () => resolve((squatter.address() as { port: number }).port));
    });
    try {
      await oscManager.setFeedbackPort(busyPort);
      await oscManager.whenListening();

      const targets = oscManager.listTargets();
      assert.deepEqual(
        targets.map((t) => t.connection),
        ["error", "error"],
        "THE GUARD. dgram reports EADDRINUSE on the socket's error EVENT, not by " +
          "throwing, so a try/catch around bind() alone never sees it — every " +
          "enabled target kept reading connected while the feedback socket that " +
          "backs it sat dead, with nothing beyond the log ever saying so.",
      );
      assert.ok(
        targets.every((t) => t.message?.includes(String(busyPort))),
        `expected every target's message to name the busy port ${busyPort}; saw: ${JSON.stringify(targets.map((t) => t.message))}`,
      );

      // Sending is a different socket. A target reported "error" over a dead
      // FEEDBACK path must not read as a target that cannot send either.
      const sent = await oscManager.testTarget({ id: BY_IP });
      assert.equal(sent.ok, true, "sending must keep working — only feedback depends on the bound socket");
    } finally {
      await new Promise<void>((resolve) => squatter.close(resolve));
      await oscManager.setFeedbackPort(PORT);
      await oscManager.whenListening();
      assert.deepEqual(
        oscManager.listTargets().map((t) => t.connection),
        ["connected", "connected"],
        "restoring a free port must clear the error, not leave it stuck",
      );
    }
  });
});

describe("the socket is wired to the ingest path", () => {
  test("a datagram on the feedback port reaches the feedback map", async () => {
    // Every other test here calls receive() directly, which proves what the
    // method does and nothing about whether anything calls it. The socket's
    // "message" handler is one line, it is the only production caller, and
    // renaming the method it points at is exactly the edit that would quietly
    // sever it — leaving a manager that decodes perfectly and never hears
    // anything.
    //
    // The only packet this file puts on a wire. It goes to 127.0.0.1, to a
    // socket THIS PROCESS bound on a port the OS handed out moments ago.
    // Nothing on the LAN is addressed and no configured target is used.
    //
    // whenListening() replaces what used to be a 3-second retry loop sending a
    // fresh datagram every 50ms — the bind is asynchronous with no callback to
    // await from out here, and a datagram sent before the socket is listening
    // is simply gone, UDP has no retry. One send, then one event-driven wait
    // for the broadcast receive() schedules, rather than guessing at a sleep.
    await oscManager.whenListening();
    const sender = dgram.createSocket("udp4");
    const packet = encodeMessage("/still/listening", [{ type: "i", value: 42 }]);
    try {
      // Wait for the broadcast that CARRIES this datagram's value, not for any
      // osc:feedback: earlier tests' receive() calls leave a throttled
      // broadcast (200ms) pending, and one landing between the listener and
      // the datagram resolved this early, before the packet had arrived.
      const fed = new Promise<void>((resolve) => {
        addBroadcastListener((channel, payload) => {
          const values = (payload as { values?: Record<string, unknown> } | undefined)?.values;
          if (channel === "osc:feedback" && values?.["*::/still/listening"] === 42) resolve();
        });
      });
      await new Promise<void>((resolve, reject) => {
        sender.send(packet, PORT, "127.0.0.1", (err) => (err ? reject(err) : resolve()));
      });
      await Promise.race([
        fed,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`no osc:feedback broadcast within 2000ms of sending to udp/${PORT}`)), 2000),
        ),
      ]);
      assert.equal(
        values()["*::/still/listening"],
        42,
        `nothing arriving on udp/${PORT} reached the feedback map — is the socket's message handler still wired to receive()?`,
      );
    } finally {
      await new Promise<void>((resolve) => sender.close(resolve));
    }
  });
});

describe("which targets send() reaches", () => {
  test("a target switched off is sent nothing, and the caller is told", async (t) => {
    // The listener stands in for the device. Sending while on, then while off,
    // then on again, and reading what arrived in order, is the proof that the
    // off one never left: UDP to loopback keeps its order, so "/on-2" arriving
    // straight after "/on-1" leaves no place where "/off" could have landed.
    const device = dgram.createSocket("udp4");
    const port = await new Promise<number>((resolve) => {
      device.bind(0, "127.0.0.1", () => resolve((device.address() as { port: number }).port));
    });
    t.after(() => device.close());
    const arrived: string[] = [];
    device.on("message", (msg) => arrived.push(...decodePacket(msg).map((m) => m.address)));
    const received = async (n: number) => {
      const deadline = Date.now() + 2000;
      while (arrived.length < n && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    };
    const ID = "eeeeeeee-0000-4000-8000-000000000005";
    await setTargets([{ id: ID, name: "Loopback desk", enabled: true, config: { host: "127.0.0.1", port } }]);

    await oscManager.send(ID, "/on-1");
    await received(1);
    await oscManager.updateTarget({ id: ID, patch: { enabled: false } });
    await assert.rejects(oscManager.send(ID, "/off"), /switched off/, "a target switched off was sent to");
    await oscManager.updateTarget({ id: ID, patch: { enabled: true } });
    await oscManager.send(ID, "/on-2");
    await received(2);
    assert.deepEqual(arrived, ["/on-1", "/on-2"], "a message reached a target that was switched off");
  });
});

describe("OSC targets are switched on", () => {
  // send() used to ignore the switch, so a target left off (as every new one was
  // made) still received every press. Now that off means off, a target an earlier
  // release wrote is read as on; every target saved since says its switch holds.
  test("a target an earlier release left off is read as on, and one switched off since stays off through a restart", async (t) => {
    const logged = captureConsole(t, "log");
    const OFF = "ffffffff-0000-4000-8000-000000000006";
    // As an earlier release wrote it: no mark, a field this build does not know,
    // and its own key order.
    const stored = { config: { port: 8000, host: IP_HOST }, enabled: false, name: "Left off", id: OFF, extra: "kept" };
    const file = path.join(TMP, "osc-targets.json");
    await fs.writeFile(file, JSON.stringify([stored]), "utf8");
    // init() binds the feedback port from settings: this file's own, never 9000.
    await settingsStore.patch({ oscFeedbackPort: PORT });
    await oscStore.reload();
    await oscManager.init();
    assert.equal(oscManager.listTargets().find((x) => x.id === OFF)?.enabled, true, "a stored target left off was not switched on");
    assert.deepEqual(await oscStore.load(), [{ ...stored, enabled: true, offMeansOff: true }], "reading it changed more than the switch");
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), [stored], "reading it wrote the file");
    assert.ok(logged.some((l) => l.startsWith("[osc]") && l.includes("Left off")), `no [osc] line names it: ${logged.join("|")}`);

    await oscManager.updateTarget({ id: OFF, patch: { enabled: false } });
    await oscStore.reload();
    await oscManager.init();
    assert.equal(oscManager.listTargets().find((x) => x.id === OFF)?.enabled, false, "the restart switched the operator's choice back on");
    await oscManager.whenListening();
  });

  test("restoring a backup with no targets in it keeps a target switched off after the upgrade off", async (t) => {
    captureConsole(t, "log");
    captureConsole(t, "warn");
    const OFF = "efefefef-0000-4000-8000-000000000009";
    await setTargets([{ id: OFF, name: "Switched off since", enabled: true, config: { host: IP_HOST, port: 8000 } }]);
    await settingsStore.patch({ oscFeedbackPort: PORT });
    await oscManager.init();
    await oscManager.updateTarget({ id: OFF, patch: { enabled: false } });
    // A backup from before the upgrade: settings.json, and no osc-targets.json in it.
    await configSnapshot.apply({ kind: "stage-utility-config", version: 1, createdAt: "2026-07-26T00:00:00.000Z", files: { "settings.json": { oscFeedbackPort: PORT, onboardingDismissed: true } } });
    // The restart a restore ends in: every file read cold from disk.
    const restored = JSON.parse(await fs.readFile(path.join(TMP, "settings.json"), "utf8"));
    assert.equal(restored.onboardingDismissed, true, "the backup's settings.json did not land");
    t.mock.method(settingsStore, "load", async () => restored);
    await oscStore.reload();
    await oscManager.init();
    assert.equal(oscManager.listTargets().find((x) => x.id === OFF)?.enabled, false, "the restore switched the operator's off back on");
    await oscManager.whenListening();
  });

  test("a restored backup's targets carry their own answer", async (t) => {
    const logged = captureConsole(t, "log");
    captureConsole(t, "warn");
    const target = { enabled: false, config: { host: IP_HOST, port: 8000 } };
    const SINCE = "efefefef-0000-4000-8000-00000000000a";
    const EARLIER = "efefefef-0000-4000-8000-00000000000b";
    await configSnapshot.apply({ kind: "stage-utility-config", version: 1, createdAt: "2026-07-26T00:00:00.000Z", files: { "osc-targets.json": [
      { ...target, id: SINCE, name: "Off since", offMeansOff: true },
      { ...target, id: EARLIER, name: "Off earlier" },
    ] } });
    await oscStore.reload();
    await oscManager.init();
    const enabled = (id: string) => oscManager.listTargets().find((x) => x.id === id)?.enabled;
    assert.equal(enabled(SINCE), false, "a backup's target switched off since the upgrade was restored on");
    assert.equal(enabled(EARLIER), true, "a backup's target an earlier release left off was restored off, and goes silent");
    assert.ok(logged.some((l) => l.startsWith("[osc] osc-targets.json") && l.includes("Off earlier") && !l.includes("Off since")), `no [osc] line names only it: ${logged.join("|")}`);
    await oscManager.whenListening();
  });

  test("on a 1.29.1-beta.4 install, whose one-time pass already ran, a target switched off since stays off and the flag goes", async (t) => {
    const logged = captureConsole(t, "log");
    // As beta.4 left it: the pass recorded in settings.json, and a target the
    // operator switched off after it, saved without the mark.
    const OFF = "bcbcbcbc-0000-4000-8000-00000000000c";
    await fs.writeFile(path.join(TMP, "osc-targets.json"), JSON.stringify([{ id: OFF, name: "Off on beta.4", enabled: false, config: { host: IP_HOST, port: 8000 } }]), "utf8");
    await settingsStore.patch({ oscFeedbackPort: PORT, oscTargetsSwitchedOn: true });
    await oscStore.reload();
    await oscManager.init();
    assert.equal(oscManager.listTargets().find((x) => x.id === OFF)?.enabled, false, "the upgrade switched beta.4's off back on");
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(TMP, "osc-targets.json"), "utf8")).map((x: { offMeansOff?: true }) => x.offMeansOff), [true], "the off was not saved with the mark");
    assert.equal("oscTargetsSwitchedOn" in JSON.parse(await fs.readFile(path.join(TMP, "settings.json"), "utf8")), false, "the flag is still in settings.json");
    assert.ok(logged.some((l) => l.startsWith("[osc]") && l.includes("Off on beta.4")), `no [osc] line names it: ${logged.join("|")}`);
    await oscManager.whenListening();
  });

  test("when the bridge cannot save, the file still says off, so an export carries them off, and the flag stays", async (t) => {
    captureConsole(t, "log");
    const warned = captureConsole(t, "warn");
    const OFF = "bcbcbcbc-0000-4000-8000-00000000000e";
    await fs.writeFile(path.join(TMP, "osc-targets.json"), JSON.stringify([{ id: OFF, name: "Off on beta.4", enabled: false, config: { host: IP_HOST, port: 8000 } }]), "utf8");
    await settingsStore.patch({ oscFeedbackPort: PORT, oscTargetsSwitchedOn: true });
    await oscStore.reload();
    // A read-only data directory fails the atomic write for real (as data-store.test.ts does).
    await fs.chmod(TMP, 0o555);
    try {
      await oscManager.init();
    } finally {
      await fs.chmod(TMP, 0o755);
    }
    // An export reads the file, which the failed save left as it was: off.
    const onDisk = JSON.parse(await fs.readFile(path.join(TMP, "osc-targets.json"), "utf8")) as { id: string; enabled: boolean }[];
    assert.equal(onDisk.find((x) => x.id === OFF)?.enabled, false, "the file shows beta.4's off ON after the failed save");
    assert.equal(oscManager.listTargets().find((x) => x.id === OFF)?.enabled, false, "the running targets show beta.4's off ON");
    assert.equal((await settingsStore.load()).oscTargetsSwitchedOn, true, "the flag went with the targets unsaved");
    assert.ok(warned.some((l) => l.includes("runs again at the next start")), `no [osc] warning: ${warned.join("|")}`);
    await oscManager.whenListening();
  });

  test("what a read switched on is judged against the file the start reads, not an earlier read of one since saved over", async (t) => {
    captureConsole(t, "log");
    captureConsole(t, "warn");
    const T = "bcbcbcbc-0000-4000-8000-00000000000f";
    const target = { id: T, name: "Saved over", config: { host: IP_HOST, port: 8000 } };
    // An earlier release's file: off, unmarked. Reading it switches the target on.
    await fs.writeFile(path.join(TMP, "osc-targets.json"), JSON.stringify([{ ...target, enabled: false }]), "utf8");
    await oscStore.reload();
    // The operator then saves it on, with the mark; the file no longer holds anything to switch on.
    await oscStore.save([{ ...target, enabled: true, offMeansOff: true }]);
    await settingsStore.patch({ oscFeedbackPort: PORT, oscTargetsSwitchedOn: true });
    await oscManager.init();
    // A read left over from the file as it WAS made the beta.4 bridge keep this one off.
    assert.equal(oscManager.listTargets().find((x) => x.id === T)?.enabled, true, "a target the operator saved on was kept off by a read of the file before the save");
    await oscManager.whenListening();
  });

  test("restoring a 1.29.1-beta.4 backup keeps the targets switched off there off", async (t) => {
    captureConsole(t, "log");
    captureConsole(t, "warn");
    const OFF = "bcbcbcbc-0000-4000-8000-00000000000d";
    await configSnapshot.apply({ kind: "stage-utility-config", version: 1, createdAt: "2026-07-26T00:00:00.000Z", files: {
      "settings.json": { oscFeedbackPort: PORT, oscTargetsSwitchedOn: true },
      "osc-targets.json": [{ id: OFF, name: "Off in the backup", enabled: false, config: { host: IP_HOST, port: 8000 } }],
    } });
    // The restart a restore ends in: every file read cold from disk.
    const restored = JSON.parse(await fs.readFile(path.join(TMP, "settings.json"), "utf8"));
    t.mock.method(settingsStore, "load", async () => restored);
    await oscStore.reload();
    await oscManager.init();
    assert.equal(oscManager.listTargets().find((x) => x.id === OFF)?.enabled, false, "the restore switched beta.4's off back on");
    await oscManager.whenListening();
  });

  test("a new target is made switched on", async () => {
    const made = (await oscManager.addTarget({ name: "New desk" })).find((x) => x.name === "New desk");
    assert.equal(made?.enabled, true);
  });
});
