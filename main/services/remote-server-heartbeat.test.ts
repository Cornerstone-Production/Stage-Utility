// The event stream's heartbeat is an event a page can see.
//
// It was an SSE comment (`: ping`), which keeps the pipe warm and reaps a dead
// client on the server's side, but EventSource never surfaces a comment: to a page,
// a server that had stopped sending looked exactly like a quiet one, and a kept
// Screens preview on a frozen server said it was live for good. Each page now takes
// its stream as down after SSE_SILENCE_MS of hearing nothing (renderer/lib/api.ts,
// the shared worker), which only works if the heartbeat is something it hears.
//
// Through the real route, over a real socket, with the heartbeat written by the
// same function start() runs on its timer.

import assert from "node:assert/strict";
import * as http from "node:http";
import { after, before, test } from "node:test";

import { serveOnSocket, type SocketServer } from "./fixtures/socket-server.js";
import { createSseReader } from "./sse-reader.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-heartbeat-", { home: true });

const { RemoteServer } = await import("./remote-server.js");
const { writeSseHeartbeats } = await import("./event-stream.js");
const { SSE_HEARTBEAT_EVENT } = await import("../types/sse.js");

let server: SocketServer;

before(async () => {
  server = await serveOnSocket(new RemoteServer().handle);
});

after(async () => {
  await server.close();
});

test("the heartbeat is a named event, which EventSource dispatches, not a comment it drops", async () => {
  const reader = createSseReader();
  const names: (string | null)[] = [];
  let req!: http.ClientRequest;
  await new Promise<void>((resolve, reject) => {
    req = http.get({ host: "127.0.0.1", port: server.port, path: "/api/events?cid=heartbeat-test" }, (res) => {
      res.setEncoding("utf8");
      let wrote = false;
      res.on("data", (chunk: string) => {
        for (const event of reader.push(chunk)) names.push(event.event);
        // The hello burst has arrived, so the stream is registered: send one beat.
        if (!wrote) {
          wrote = true;
          setImmediate(writeSseHeartbeats);
        }
        if (names.includes(SSE_HEARTBEAT_EVENT)) resolve();
      });
    });
    req.on("error", reject);
    setTimeout(() => reject(new Error(`no heartbeat event; saw ${JSON.stringify(names)}`)), 3000).unref();
  });
  req.destroy();
  assert.ok(names.includes(SSE_HEARTBEAT_EVENT));
});

// A stream whose client stopped reading is dropped, by the heartbeat and by a
// broadcast alike: one 8 MB frame is more than the socket buffers take, so what is
// left over sits in the server's write buffer, past the 2 MB a stream may hold.
// Both paths go through the same drop; each test takes one of them.
const { broadcast } = await import("./broadcaster.js");

/** Open a stream, then stop reading it. Resolves once the hello burst has arrived. */
function stalledStream(): Promise<{ closed: Promise<void>; req: http.ClientRequest }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port: server.port, path: "/api/events" }, (res) => {
      const closed = new Promise<void>((done) => res.socket.once("close", () => done()));
      res.once("data", () => {
        res.pause();
        resolve({ closed, req });
      });
    });
    req.on("error", (err: NodeJS.ErrnoException) => (err.code === "ECONNRESET" ? undefined : reject(err)));
  });
}

const STALL_FRAME = "x".repeat(8_000_000);

async function droppedWithin(closed: Promise<void>, ms: number, what: string): Promise<void> {
  let timer!: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`a stalled stream was not dropped by ${what}`)), ms);
  });
  try {
    await Promise.race([closed, late]);
  } finally {
    clearTimeout(timer);
  }
}

test("the heartbeat drops a stream whose client stopped reading", async () => {
  const { closed, req } = await stalledStream();
  try {
    broadcast("reap:test", STALL_FRAME);
    writeSseHeartbeats();
    await droppedWithin(closed, 2000, "the heartbeat");
  } finally {
    req.destroy();
  }
});

test("a broadcast drops a stream whose client stopped reading", async () => {
  const { closed, req } = await stalledStream();
  try {
    broadcast("reap:test", STALL_FRAME);
    broadcast("reap:test", "next");
    await droppedWithin(closed, 2000, "a broadcast");
  } finally {
    req.destroy();
  }
});
