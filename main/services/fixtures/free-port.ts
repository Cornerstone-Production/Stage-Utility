// free-port.ts — a port nothing holds right now, for a test that must tell a
// service which port to bind instead of letting it pick.
//
// The port is closed before it is returned, so another process can take it
// before the caller binds; that race is inherent. The app's own server never
// takes a port from here: bootServer and an in-process RemoteServer hold theirs
// from the moment it is chosen (held-port.ts). A spawned child that binds one
// can lose it: publish/servicecue/test/worker.integration.test.ts retries on a
// fresh port; video/audio-listen-integration.test.ts (MediaMTX, configured by
// port number) does not, and fails when it loses one.

import dgram from "node:dgram";
import net from "node:net";

/** A TCP port free on 127.0.0.1. */
export function tcpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

/** A UDP port free on 127.0.0.1. */
export function udpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket("udp4");
    sock.once("error", reject);
    sock.bind(0, "127.0.0.1", () => {
      const { port } = sock.address();
      sock.close(() => resolve(port));
    });
  });
}
