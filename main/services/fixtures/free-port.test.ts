import assert from "node:assert/strict";
import dgram from "node:dgram";
import { once } from "node:events";
import { networkInterfaces } from "node:os";
import { test } from "node:test";

import { udpPort } from "./free-port.js";

const lan = Object.values(networkInterfaces()).flat().find((a) => a?.family === "IPv4" && !a.internal)?.address;

test("a UDP port held on the LAN address is free on loopback and refused on every address", { skip: lan ? false : "this machine has no address but loopback" }, async (t) => {
  const holder = dgram.createSocket("udp4");
  t.after(() => holder.close());
  holder.bind(0, lan);
  await once(holder, "listening");
  const { port } = holder.address();

  // The system picks the port, so have it pick the held one.
  const bind = dgram.Socket.prototype.bind as (this: dgram.Socket, ...args: unknown[]) => dgram.Socket;
  t.mock.method(dgram.Socket.prototype, "bind", function (this: dgram.Socket, _port: number, ...rest: unknown[]) {
    return bind.call(this, port, ...rest);
  });

  assert.equal(await udpPort(), port);
  await assert.rejects(udpPort("0.0.0.0"), { code: "EADDRINUSE" });
});
