// free-port.ts — a port nothing holds right now: for a test that must tell a
// service which port to bind instead of letting it pick, and for one that needs an
// address nothing answers on, so that a dial is refused.
//
// Asked on the address the service will bind. A port another app holds on the LAN
// address is free on 127.0.0.1 and taken for a service that binds every address.
// Everything tested here that binds a UDP port binds every address; a TCP one says
// which it wants.
//
// The port is closed before it is returned, so another process can take it
// before the caller binds; that race is inherent. The app's own server never
// takes a port from here: bootServer and an in-process RemoteServer hold theirs
// from the moment it is chosen (held-port.ts). A spawned child that binds one
// can lose it, and its test starts it again on fresh ports:
// publish/servicecue/test/worker.integration.test.ts and
// video/audio-listen-integration.test.ts.

import dgram from "node:dgram";
import net from "node:net";

/** A TCP port free on `host`. */
export function tcpPort(host: "127.0.0.1" | "0.0.0.0" = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, host, () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

/** A UDP port free on every IPv4 address. */
export function udpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket("udp4");
    // A failed bind leaves the socket open.
    sock.once("error", (err) => sock.close(() => reject(err)));
    sock.bind(0, "0.0.0.0", () => {
      const { port } = sock.address();
      sock.close(() => resolve(port));
    });
  });
}
