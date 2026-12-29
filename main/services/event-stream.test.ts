// The event transport, through the server's real request handler on a real socket.
//
// Written before the transport left remote-server.ts, and driven only through
// what a client or a producer can see, so it holds the same whichever file the
// code lives in: what a stream is sent at connect and in what order, what a poll
// client's first answer is, how a client is counted as wanting a channel, and
// what the fan-out skips. A poll client outlives its request by 30 s, so the
// tests that count clients run before any that poll. The hello burst's channel NAMES are also read from the
// source by renderer/lib/hydrated-channels.test.ts; this holds the ORDER and the
// transports' agreement, which that scan cannot see.

import assert from "node:assert/strict";
import * as http from "node:http";
import { after, before, test } from "node:test";

import { createSseReader } from "./sse-reader.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { until } from "./fixtures/within.js";

tempDataDir("stage-event-stream-", { home: true });
// Bound before remote-server.ts reads it, and handed to its listen.
const { port } = await import("./fixtures/held-port.js");
process.env.STAGE_UTILITY_FRIENDLY_PORT = "0";

const { RemoteServer } = await import("./remote-server.js");
const { broadcast, channelHasSubscribers, channelSubscriberCount } = await import("./broadcaster.js");
const { SERVER_VERSION } = await import("./server-version.js");

/** One channel per line, in the order the stream writes them at connect. */
const HELLO_BURST = [
  "server:hello",
  "stage:state-changed",
  "pco:live",
  "propresenter:status",
  "propresenter:instances",
  "spl:metrics",
  "spl:history",
  "attendance:history",
  "service-timeline:history",
  "baptism:state",
  "obs:status",
  "reaper:status",
  "pvp:status",
  "scores:status",
  "resi:status",
  "resi:devices",
  "resi:feeds",
  "youtube:status",
  "update:status",
  "companion:signals",
  "osc:feedback",
  "people:count",
  "wireless:channels",
  "wireless:chargers",
  "calendar:grid",
  "displays:presence",
  "video:state",
  "video:probe",
  "messages:state",
  "home:snoozes",
  "boards:changed",
  "trends:prefs",
  "servicecue:lists",
];

const server = new RemoteServer();

before(async () => {
  await server.start();
});

after(async () => {
  await server.stop();
});

const request = (method: string, pathname: string, body?: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: pathname, headers: body ? { "Content-Type": "application/json" } : {} }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });

const subscribe = (cid: string, channels: string[]) => request("POST", "/api/events/subscribe", JSON.stringify({ cid, channels }));

interface Stream {
  frames: { event: string | null; data: string }[];
  close(): Promise<void>;
}

/** An event stream held open, resolved once its first frames are in. */
function openStream(query: string): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const reader = createSseReader();
    const frames: Stream["frames"] = [];
    let settled = false;
    const req = http.get({ host: "127.0.0.1", port, path: `/api/events${query}` }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        for (const e of reader.push(chunk)) frames.push({ event: e.event, data: e.data });
        if (!settled && frames.some((f) => f.event === "servicecue:lists")) {
          settled = true;
          resolve({
            frames,
            close: () =>
              new Promise<void>((done) => {
                res.once("close", () => setImmediate(done));
                req.destroy();
              }),
          });
        }
      });
    });
    req.on("error", (err) => (err as NodeJS.ErrnoException).code === "ECONNRESET" ? undefined : reject(err));
  });
}

interface PollAnswer {
  now: number;
  seq: number;
  resync: boolean;
  frames: { channel: string; data: unknown }[];
}
const poll = async (query: string): Promise<PollAnswer> => {
  const r = await request("GET", `/api/events/poll${query}`);
  assert.equal(r.status, 200, r.body);
  return JSON.parse(r.body) as PollAnswer;
};

test("with nobody connected a channel has no subscribers; a stream with no filter wants every channel", async () => {
  assert.equal(channelHasSubscribers("characterize:any"), false);
  assert.equal(channelSubscriberCount("characterize:any"), 0);
  const s = await openStream("");
  try {
    assert.equal(channelHasSubscribers("characterize:any"), true);
    assert.equal(channelSubscriberCount("characterize:any"), 1);
  } finally {
    await s.close();
  }
  await until(() => channelSubscriberCount("characterize:any") === 0, "the closed stream was still counted");
});

test("a stream is sent the hello burst, every channel once and in this order, as soon as it connects", async () => {
  const s = await openStream("?cid=hello-order");
  try {
    assert.deepEqual(
      s.frames.slice(0, HELLO_BURST.length).map((f) => f.event),
      HELLO_BURST,
    );
    assert.deepEqual(JSON.parse(s.frames[0]!.data), { version: SERVER_VERSION });
  } finally {
    await s.close();
  }
});

test("a broadcast reaches a stream that named the channel and skips one that did not", async () => {
  const wants = await openStream("?cid=fan-wants");
  const skips = await openStream("?cid=fan-skips");
  const open = await openStream("?cid=fan-open");
  try {
    await subscribe("fan-wants", ["characterize:fan"]);
    await subscribe("fan-skips", ["characterize:other"]);
    broadcast("characterize:fan", { ok: true });
    await until(() => wants.frames.some((f) => f.event === "characterize:fan"), "the stream that named it never got it");
    await until(() => open.frames.some((f) => f.event === "characterize:fan"), "the stream with no filter never got it");
    assert.equal(skips.frames.some((f) => f.event === "characterize:fan"), false);
    assert.deepEqual(JSON.parse(wants.frames.find((f) => f.event === "characterize:fan")!.data), { ok: true });
  } finally {
    await Promise.all([wants.close(), skips.close(), open.close()]);
  }
});
test("a reported filter counts a client for the channels it named and no others, on both transports", async () => {
  const stream = await openStream("?cid=count-stream");
  await subscribe("count-stream", ["characterize:a"]);
  await poll("?cid=count-poll");
  await subscribe("count-poll", ["characterize:a", "characterize:b"]);
  try {
    assert.equal(channelSubscriberCount("characterize:a"), 2);
    assert.equal(channelSubscriberCount("characterize:b"), 1, "only the poll client named b");
    assert.equal(channelSubscriberCount("characterize:c"), 0);
    assert.equal(channelHasSubscribers("characterize:c"), false);
  } finally {
    await stream.close();
  }
  await until(() => channelSubscriberCount("characterize:a") === 1, "the closed stream was still counted");
});

test("a poll client with no position is sent the same burst, in the same order, in the same payloads", async () => {
  const s = await openStream("?cid=hello-same");
  const first = await poll("?cid=poller-first");
  try {
    assert.equal(first.resync, false, "nothing was lost to a client that asked for nothing");
    assert.deepEqual(
      first.frames.map((f) => f.channel),
      HELLO_BURST,
    );
    assert.deepEqual(first.frames[0]!.data, { version: SERVER_VERSION });
    // The same payload where nothing moves between the two reads (messages:state
    // carries the server's clock, so it is left out).
    for (const channel of ["pco:live", "baptism:state", "trends:prefs", "servicecue:lists"]) {
      const streamed = s.frames.find((f) => f.event === channel)!;
      const polled = first.frames.find((f) => f.channel === channel)!;
      assert.deepEqual(polled.data, JSON.parse(streamed.data), channel);
    }
  } finally {
    await s.close();
  }
});

test("a poll client asking from its last position is sent only what was broadcast since, filtered by what it named", async () => {
  const first = await poll("?cid=poller-since");
  assert.equal((await subscribe("poller-since", ["characterize:wanted"])).status, 200);
  broadcast("characterize:wanted", { n: 1 });
  broadcast("characterize:skipped", { n: 2 });
  const next = await poll(`?cid=poller-since&since=${first.seq}`);
  assert.equal(next.resync, false);
  assert.deepEqual(next.frames, [{ channel: "characterize:wanted", data: { n: 1 } }]);
  assert.equal(next.seq, first.seq + 2, "the buffer counts what it was handed, wanted or not");
});

test("a poll client whose position is ahead of this process is sent a snapshot and told to resync", async () => {
  const answer = await poll("?cid=poller-ahead&since=999999999");
  assert.equal(answer.resync, true);
  assert.deepEqual(
    answer.frames.map((f) => f.channel),
    HELLO_BURST,
  );
});

test("a poll request with no usable cid is refused 400", async () => {
  assert.equal((await request("GET", "/api/events/poll")).status, 400);
});

