// held-port.ts — loaded (`--import`) into a server.ts a test starts, ahead of
// server.ts itself, or imported by a test ahead of remote-server.ts, so the
// server cannot lose its port.
//
// A port chosen by the test and bound later by the server is free only when
// chosen: an outbound connection anywhere on the machine is given ports from
// the same range, and the server then retries its bind for a minute, having
// already read and rewritten the stores. Here the port is bound before it is
// named: the system picks it at bind time, it is set as STAGE_UTILITY_PORT
// before server.ts reads that, and the server's own listen on it is handed this
// socket. Every other use of the port (the LAN URL, the updater's, the
// listening line) names the port served. Only the main port's listen is taken
// over, once; every other listen is the server's own.

import net from "node:net";

const held = net.createServer();
await new Promise<void>((resolve, reject) => {
  held.once("error", reject);
  held.listen(0, "0.0.0.0", () => resolve());
});
// Held, not served: a process that fails before its server takes the socket
// ends as it would have without it, rather than waiting on a socket nobody uses.
held.unref();
/** The port the server will serve on, already bound. */
export const port = (held.address() as net.AddressInfo).port;
process.env.STAGE_UTILITY_PORT = String(port);
// The test reads the port from here, and serves nothing it did not see held.
console.log(`[held-port] ${port}`);

const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
  if (args[0] !== port) return listen.apply(this, args as Parameters<typeof listen>);
  net.Server.prototype.listen = listen;
  // listen(handle) serves on the bound socket; a callback, if one was passed, is kept.
  // ref(): the socket is now this server's, and keeps the process up as any
  // listening server does.
  const cb = args.find((a) => typeof a === "function") as (() => void) | undefined;
  const served = cb ? listen.call(this, held, cb) : listen.call(this, held);
  this.ref();
  return served;
} as typeof listen;
