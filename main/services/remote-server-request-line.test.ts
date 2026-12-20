// What the request handler does with a request line no URL parser will take.
//
// `GET //` and its kin are valid HTTP request targets that `new URL()` refuses.
// The parse ran outside the handler's try, in an async function, so each became
// an unhandled rejection (a stack trace into /log) and the request got no answer
// at all: the socket hung until the client gave up. A raw socket, because an HTTP
// client normalises these targets before sending them.

import assert from "node:assert/strict";
import * as net from "node:net";
import { after, before, test } from "node:test";

import { serveOnSocket, type SocketServer } from "./fixtures/socket-server.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-request-line-", { home: true });
const { RemoteServer } = await import("./remote-server.js");

let server: SocketServer;
before(async () => {
  server = await serveOnSocket(new RemoteServer().handle);
});
after(async () => {
  await server.close();
});

/** Send one raw request line and return the status line, or fail if none comes. */
function statusLineFor(target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(server.port, "127.0.0.1");
    let text = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no answer to GET ${target} within 2s`));
    }, 2000);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      text += chunk;
      const end = text.indexOf("\r\n");
      if (end < 0) return;
      clearTimeout(timer);
      socket.destroy();
      resolve(text.slice(0, end));
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.write(`GET ${target} HTTP/1.1\r\nHost: ${server.host}\r\nConnection: close\r\n\r\n`);
  });
}

for (const target of ["//", "//x:99999/", "//[::1", "http://[/"]) {
  test(`a request target no URL parser takes is answered 400, not left hanging: ${target}`, async () => {
    assert.equal(await statusLineFor(target), "HTTP/1.1 400 Bad Request");
  });
}

test("an ordinary target is still answered", async () => {
  assert.equal(await statusLineFor("/api/version"), "HTTP/1.1 200 OK");
});
