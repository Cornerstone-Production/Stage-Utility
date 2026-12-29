import assert from "node:assert/strict";
import dgram from "node:dgram";
import { once } from "node:events";
import { networkInterfaces } from "node:os";
import { test } from "node:test";

import { udpPort } from "./free-port.js";

const lan = Object.values(networkInterfaces()).flat().find((a) => a?.family === "IPv4" && !a.internal)?.address;

test("a UDP port held on the LAN address is refused, though loopback has it free", { skip: lan ? false : "this machine has no address but loopback" }, async (t) => {
  const holder = dgram.createSocket("udp4");
  t.after(() => holder.close());
  holder.bind(0, lan);
  await once(holder, "listening");
  const { port } = holder.address();

  const loopback = dgram.createSocket("udp4");
  loopback.bind(port, "127.0.0.1");
  await once(loopback, "listening");
  await new Promise<void>((resolve) => loopback.close(() => resolve()));

  // The system picks the port, so have it pick the held one.
  const bind = dgram.Socket.prototype.bind as (this: dgram.Socket, ...args: unknown[]) => dgram.Socket;
  t.mock.method(dgram.Socket.prototype, "bind", function (this: dgram.Socket, _port: number, ...rest: unknown[]) {
    return bind.call(this, port, ...rest);
  });

  await assert.rejects(udpPort(), { code: "EADDRINUSE" });
});
