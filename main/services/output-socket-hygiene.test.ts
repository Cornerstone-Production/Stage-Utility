// An output socket is send-only, so it must never be what stops a switcher from
// talking to it, and never what keeps the server alive. RossTalk's had all three
// of these from the start; TSL's had none:
//
//   drain     bytes the far end sends are read and dropped. Unread, they fill the
//             receive buffer, the peer's own writes stall, and the socket's close
//             is never delivered (the EOF queues behind the unread bytes), so a
//             switcher that sent a banner and then closed was never dialled again.
//   unref     an idle connection does not hold the process open
//   reconnect a queued retry does not hold it open either
//
// The unref of the live socket is asserted by spying on Socket.prototype.unref
// rather than by spawning a child that must exit: the server's shutdown ends in
// process.exit, so the property matters to tests and to a bare process, not to a
// stop, and a child per case is not worth it.

import assert from "node:assert/strict";
import net from "node:net";
import { test, type TestContext } from "node:test";
import { until } from "./fixtures/within.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-output-hygiene-", { home: true });

const { RossTalkConnection } = await import("./rosstalk-manager.js");
const { tslService } = await import("./tsl-service.js");

interface Peer {
  port: number;
  sockets: net.Socket[];
}

/** A switcher that runs `onAccept` for each connection and holds it open otherwise. */
async function peer(t: TestContext, onAccept: (s: net.Socket) => void): Promise<Peer> {
  const p: Peer = { port: 0, sockets: [] };
  const server = net.createServer((s) => {
    p.sockets.push(s);
    s.on("error", () => {});
    onAccept(s);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  p.port = (server.address() as net.AddressInfo).port;
  t.after(async () => {
    for (const s of p.sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return p;
}

interface Output {
  name: string;
  start(port: number): void;
  stop(): void;
  retryTimer(): NodeJS.Timeout | null;
}

function outputs(t: TestContext): Output[] {
  const ross = new RossTalkConnection("hygiene", () => {});
  t.after(() => {
    ross.stop();
    tslService.setConnectionListener(() => {});
    tslService.stop();
  });
  const timer = (o: object) => (o as { reconnectTimer: NodeJS.Timeout | null }).reconnectTimer;
  return [
    { name: "TSL", start: (port) => tslService.configure("127.0.0.1", port, []), stop: () => tslService.stop(), retryTimer: () => timer(tslService) },
    { name: "RossTalk", start: (port) => ross.configure("127.0.0.1", port), stop: () => ross.stop(), retryTimer: () => timer(ross) },
  ];
}

const NAMES = ["TSL", "RossTalk"];

for (const name of NAMES) {
  test(`${name}: a switcher that talks does not stall on its own writes`, async (t) => {
    const out = outputs(t).find((o) => o.name === name)!;
    // Far more than any loopback buffer holds, so only a reader lets it finish.
    const TOTAL = 64 * 1024 * 1024;
    let flushed = false;
    const p = await peer(t, (s) => {
      let left = TOTAL;
      const chunk = Buffer.alloc(64 * 1024);
      const pump = (): void => {
        while (left > 0) {
          left -= chunk.length;
          if (!s.write(chunk, left <= 0 ? () => (flushed = true) : undefined) && left > 0) return void s.once("drain", pump);
        }
      };
      pump();
    });
    out.start(p.port);
    await until(() => flushed, `the switcher's ${TOTAL >> 20} MB to be read off the socket`, 8000);
  });

  test(`${name}: a switcher that sends a banner and closes is dialled again`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const out = outputs(t).find((o) => o.name === name)!;
    const p = await peer(t, (s) => {
      s.write("banner\r\n");
      setImmediate(() => s.end());
    });
    out.start(p.port);
    await until(() => out.retryTimer() !== null, "the close to queue a retry");
    t.mock.timers.tick(3000);
    await until(() => p.sockets.length === 2, "the second dial");
  });

  test(`${name}: an idle connection and a queued retry do not hold the process open`, async (t) => {
    const out = outputs(t).find((o) => o.name === name)!;
    const unreffed: unknown[] = [];
    const real = net.Socket.prototype.unref;
    t.mock.method(net.Socket.prototype, "unref", function (this: net.Socket) {
      unreffed.push(this);
      return real.call(this);
    });
    const p = await peer(t, () => {});
    out.start(p.port);
    await until(() => p.sockets.length === 1, "the connection");
    assert.equal(unreffed.length, 1, "the connected socket was left holding the process open");

    // Close it from the far end: the retry that queues must not hold the process either.
    p.sockets[0].destroy();
    await until(() => out.retryTimer() !== null, "the retry to queue");
    assert.equal(out.retryTimer()!.hasRef(), false, "a queued reconnect holds the process open");
  });
}
