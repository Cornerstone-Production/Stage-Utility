// How many clients the event transport holds, and what it says on /log as they
// come and go.
//
// Nothing capped the streams or the poll clients: one client opened 1,586
// streams, each a 200, and a stream that never reads can hold 2 MB before the
// heartbeat reaps it. Past the caps a client is refused 503 with the reason.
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
const { MAX_EVENT_STREAMS, MAX_POLL_CLIENTS } = await import("./event-stream.js");

const server = new RemoteServer();

/** Every [events] line the server writes while this file runs. */
const eventLines: string[] = [];
const realLog = console.log;
const realWarn = console.warn;
const collect =
  (real: (...args: unknown[]) => void) =>
  (...args: unknown[]): void => {
    const line = args.map(String).join(" ");
    if (line.startsWith("[events]")) eventLines.push(line);
    real(...args);
  };

before(async () => {
  console.log = collect(realLog);
  console.warn = collect(realWarn);
  await server.start();
});

after(async () => {
  console.log = realLog;
  console.warn = realWarn;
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

test("past the most streams it holds the server refuses the next 503 with the reason, says so once, and takes one again when one closes", async () => {
  const open: { close: () => void }[] = [];
  try {
    for (let i = 0; i < MAX_EVENT_STREAMS; i++) {
      const s = await openStream();
      assert.equal(s.status, 200, `stream ${i + 1} of ${MAX_EVENT_STREAMS}`);
      open.push(s);
    }
    eventLines.length = 0;
    const refused = await refusedStream();
    assert.equal(refused.status, 503);
    assert.match(refused.body, /too many event streams are open/);
    assert.equal((await refusedStream()).status, 503);
    const refusals = eventLines.filter((l) => l.includes("refused one"));
    assert.equal(refusals.length, 1, `a line per refusal:\n${refusals.join("\n")}`);
    assert.match(refusals[0]!, /^\[events\] event streams: refused one, \d+ are open, the most this server holds/);

    open.pop()!.close();
    await until(() => channelSubscriberCount("bounds:any") === MAX_EVENT_STREAMS - 1, "the server never saw the stream close");
    const again = await openStream();
    assert.equal(again.status, 200, "a closed stream gave its place back");
    open.push(again);
  } finally {
    for (const s of open) s.close();
  }
  await until(() => channelSubscriberCount("bounds:any") === 0, "the streams were still counted");
});

/** A stream request read to its end, for one the server refuses. */
function refusedStream(): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/events" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        body += c;
        if (res.statusCode === 200) req.destroy();
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      res.on("close", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", (err: NodeJS.ErrnoException) => (err.code === "ECONNRESET" ? undefined : reject(err)));
  });
}

const poll = (cid: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: `/api/events/poll?cid=${cid}` }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    }).on("error", reject);
  });

// Last: a poll client is held for 30 s after its last poll.
test("past the most poll clients it holds a new cid is refused 503, and one it already holds is still answered", async () => {
  for (let i = 0; i < MAX_POLL_CLIENTS; i++) {
    assert.equal((await poll(`bounds-${i}`)).status, 200, `poll client ${i + 1} of ${MAX_POLL_CLIENTS}`);
  }
  eventLines.length = 0;
  const refused = await poll("bounds-one-too-many");
  assert.equal(refused.status, 503);
  assert.match(refused.body, /too many poll clients/);
  assert.equal((await poll("bounds-0")).status, 200, "a client already held keeps polling");
  assert.equal(eventLines.filter((l) => /^\[events\] poll clients: refused one, \d+ are polling/.test(l)).length, 1);
});
