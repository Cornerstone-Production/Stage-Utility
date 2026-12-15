// What the event transport says on /log as clients come and go.
//
// It wrote one line per stream connect and one per close into a log ring of
// 10,000 lines, so a kiosk reconnecting in a loop, or a building of screens
// coming back after a restart, evicted everything /log was opened to read. The
// count is now said at most once per 10 s, and always where it settled.
//
// Its own file because the transport's client set is module state, and a poll
// client outlives its request by 30 s.

import assert from "node:assert/strict";
import * as http from "node:http";
import { after, before, test } from "node:test";

import { tcpPort } from "./fixtures/free-port.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { until } from "./fixtures/within.js";

tempDataDir("stage-event-bounds-", { home: true });
const port = await tcpPort();
process.env.STAGE_UTILITY_PORT = String(port);
process.env.STAGE_UTILITY_FRIENDLY_PORT = "0";

const { RemoteServer } = await import("./remote-server.js");
const { channelSubscriberCount } = await import("./broadcaster.js");

const server = new RemoteServer();

/** Every [events] line the server writes while this file runs. */
const eventLines: string[] = [];
const realLog = console.log;

before(async () => {
  console.log = (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    if (line.startsWith("[events]")) eventLines.push(line);
    realLog(...args);
  };
  await server.start();
});

after(async () => {
  console.log = realLog;
  await server.stop();
});

/** An event stream, resolved with its closer once the server has sent its first frame. */
function openStream(): Promise<{ status: number; close: () => void }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/events" }, (res) => {
      const close = () => req.destroy();
      if (res.statusCode !== 200) {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, close }));
        return;
      }
      res.once("data", () => resolve({ status: 200, close }));
    });
    req.on("error", (err: NodeJS.ErrnoException) => (err.code === "ECONNRESET" ? undefined : reject(err)));
  });
}

test("a hundred streams opening and closing are a line or two on /log, and the last says where the count settled", async () => {
  eventLines.length = 0;
  for (let i = 0; i < 100; i++) {
    const s = await openStream();
    s.close();
    await until(() => channelSubscriberCount("bounds:any") === 0, "the server never saw the stream close");
  }
  assert.ok(eventLines.length >= 1, "the first change is said at once");
  assert.ok(eventLines.length <= 3, `one line per connect and close:\n${eventLines.slice(0, 6).join("\n")}`);
  await until(() => /^\[events\] 0 streams, 0 poll clients \(was /.test(eventLines.at(-1) ?? ""), () => `the count never settled on /log: ${eventLines.at(-1)}`, 12_000);
});
