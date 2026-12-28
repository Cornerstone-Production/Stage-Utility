// renderer/main/video/whep-client.test.ts — a fake RTCPeerConnection and a fakeNetwork
// of each test's own routes, no jsdom: nothing here touches the
// DOM beyond a plain object standing in for the <video> element. Most tests
// never fire `ontrack` at all; the two that do (a superseded attempt's late
// track, below) fire it directly rather than through a real MediaStream/track
// dispatch.

import { strict as assert } from "node:assert";
import { after, afterEach, mock, test, type TestContext } from "node:test";

import { fakeNetwork, reply } from "../../../main/services/fixtures/fake-network.js";
import { startWhep } from "./whep-client.js";
import { FAKE_SDP, FakePeerConnection, installFakePeerConnection } from "../../test-fixtures/fake-peer-connection.js";

// window.location.href resolves a RELATIVE `url` argument into an absolute
// WHEP endpoint (an absolute `url`, e.g. an external feed's, is untouched by
// this) — not, any longer, where a Location header resolves; that is against
// the endpoint itself now (see whep-client.ts's deleteSession).
(globalThis as unknown as { window: unknown }).window = { location: { href: "http://localhost:8788/" } };
const PAGE = "http://localhost:8788";

const restorePeerConnection = installFakePeerConnection();
after(restorePeerConnection);

const video = {} as HTMLVideoElement;

afterEach(() => {
  FakePeerConnection.reset();
});

/** The relay's answer to an offer: 201, the SDP answer, and where the session is. */
const created = (location: string | null) => new Response(FAKE_SDP, { status: 201, headers: location ? { Location: location } : {} });
/** The relay's answer to a DELETE of a session. */
const dropped = () => new Response(null, { status: 200 });
/** A 201 whose answer cannot be read: the body fails when it is. */
const unreadable = (location: string) =>
  new Response(new ReadableStream({ start: (c) => c.error(new Error("body already consumed")) }), { status: 201, headers: { Location: location } });

test("a 201 with a Location DELETEs that address on stop", async (t) => {
  const net = fakeNetwork(
    {
      [`POST ${PAGE}/video/p/whep`]: () => created("/video/p/whep/1f2e3d4c"),
      [`DELETE ${PAGE}/video/p/whep/1f2e3d4c`]: dropped,
    },
    t,
  );

  const session = await startWhep("/video/p/whep", video);
  const result = await session.stop();

  assert.equal(result.ok, true, "expected stop() to report the DELETE as ok");
  const del = net.requests.find((c) => c.method === "DELETE");
  assert.ok(del, "expected a DELETE call to the relay");
  assert.equal(new URL(del!.url).pathname, "/video/p/whep/1f2e3d4c");
});

test("a 404 closes the peer connection and rejects", async (t) => {
  fakeNetwork({ [`POST ${PAGE}/video/p/whep`]: () => reply(404, { error: "no stream on this path" }) }, t);

  await assert.rejects(() => startWhep("/video/p/whep", video), /WHEP 404/);
  const pc = FakePeerConnection.instances.at(-1);
  assert.equal(pc?.closed, true, "expected the peer connection to be closed on a non-201 response");
});

test("a POST that fails outright closes the peer connection and rethrows", async (t) => {
  fakeNetwork(
    {
      [`POST ${PAGE}/video/p/whep`]: () => {
        throw new TypeError("fetch failed");
      },
    },
    t,
  );

  await assert.rejects(() => startWhep("/video/p/whep", video), /fetch failed/);
  assert.equal(FakePeerConnection.instances.at(-1)?.closed, true, "a failed POST left the peer connection open");
});

test("an offer that cannot be made closes the peer connection and rethrows, with nothing POSTed", async (t) => {
  // The relay would answer; a request to it is what this test says must not be made.
  const net = fakeNetwork({ [`POST ${PAGE}/video/p/whep`]: () => created(null) }, t);
  const realCreateOffer = FakePeerConnection.prototype.createOffer;
  FakePeerConnection.prototype.createOffer = async () => {
    throw new Error("createOffer failed");
  };
  try {
    await assert.rejects(() => startWhep("/video/p/whep", video), /createOffer failed/);
  } finally {
    FakePeerConnection.prototype.createOffer = realCreateOffer;
  }
  assert.equal(FakePeerConnection.instances.at(-1)?.closed, true, "a failed offer left the peer connection open");
  assert.deepEqual(net.requests, [], "nothing should reach the relay when there is no offer");
});

test("an absolute, cross-origin endpoint's relative Location resolves against THAT origin, not the page's", async (t) => {
  const RELAY = "http://relay.example.org:8890";
  const net = fakeNetwork(
    {
      // A relative path — exactly what MediaMTX sends — that must resolve
      // against the RELAY's origin, never against window.location.href
      // (this app's own origin, "http://localhost:8788/").
      [`POST ${RELAY}/whep`]: () => created("/whep/9f8e7d6c"),
      [`DELETE ${RELAY}/whep/9f8e7d6c`]: dropped,
    },
    t,
  );

  const session = await startWhep("http://relay.example.org:8890/whep", video);
  await session.stop();

  const del = net.requests.find((c) => c.method === "DELETE");
  assert.ok(del, "expected a DELETE call");
  const url = new URL(del!.url);
  assert.equal(url.origin, "http://relay.example.org:8890", "the DELETE went to this app's own origin instead of the relay's");
  assert.equal(url.pathname, "/whep/9f8e7d6c");
});

test("a 201 whose answer cannot be read closes the peer connection, DELETEs the session, and rethrows", async (t) => {
  const net = fakeNetwork(
    {
      [`POST ${PAGE}/video/p/whep`]: () => unreadable("/video/p/whep/leaked"),
      [`DELETE ${PAGE}/video/p/whep/leaked`]: dropped,
    },
    t,
  );

  await assert.rejects(() => startWhep("/video/p/whep", video), /body already consumed/);

  const pc = FakePeerConnection.instances.at(-1);
  assert.equal(pc?.closed, true, "expected the peer connection closed rather than left open");
  const del = net.requests.find((c) => c.method === "DELETE");
  assert.ok(del, "expected the relay told to drop the session the 201 already created, not left to leak until its own timeout");
});

// ── a superseded attempt's late track ────────────────────────────────────
//
// These two fire `ontrack` from INSIDE `setRemoteDescription` (the fake's
// onSetRemoteDescription hook), to reproduce the real window the
// `stopped`-only guard missed — the caller's `end()` aborts the attempt
// (setting its AbortSignal, not yet `stopped`, since that only flips once
// `stop()` itself has been awaited) WHILE setRemoteDescription is still in
// flight, and the browser fires `track` for this now-abandoned session
// before that promise ever settles.

function relayFor(t: TestContext) {
  return fakeNetwork(
    {
      [`POST ${PAGE}/v/whep`]: () => created("/v/whep/x"),
      [`DELETE ${PAGE}/v/whep/x`]: dropped,
    },
    t,
  );
}

test("a normal ontrack after stop() does not touch srcObject", async (t) => {
  relayFor(t);
  const video = { srcObject: null as unknown } as unknown as HTMLVideoElement;

  const session = await startWhep("/v/whep", video);
  const pc = FakePeerConnection.instances.at(-1)!;
  const handler = pc.ontrack; // a browser keeps the handler after close(); grab it first
  await session.stop();
  handler?.({ streams: ["A"], track: {} });

  assert.equal(video.srcObject, null, "a track delivered after stop() must not set srcObject");
});

test("a session aborted while setRemoteDescription is in flight must not let its late track overwrite the replacement's stream", async (t) => {
  relayFor(t);
  const video = { srcObject: null as unknown } as unknown as HTMLVideoElement;
  const controller = new AbortController();
  FakePeerConnection.onSetRemoteDescription = (pc) => {
    // The caller's end() runs while SRD is still in flight — this attempt's
    // signal is aborted, but `stopped` (whep-client.ts's own flag) is not
    // set until `stop()` itself is awaited, below.
    controller.abort();
    (video as unknown as { srcObject: unknown }).srcObject = "B"; // a newer attempt attaches
    pc.ontrack?.({ streams: ["A"], track: {} }); // SRD "completes": the browser fires track for THIS session
  };

  const session = await startWhep("/v/whep", video, { signal: controller.signal });
  await session.stop();

  assert.equal(video.srcObject, "B", "the abandoned session's late track must not overwrite the newer attempt's stream");
});

// ── the DELETE reaches the relay before the peer connection closes ────────
//
// MediaMTX answers a DELETE for a session whose peer connection has already
// closed with 404 (checked against v1.21.1: 200 before the close, 404 after),
// so closing first turned every teardown into a failed one.

function stubDeleteWith(t: TestContext, answer: () => Promise<Response>) {
  fakeNetwork(
    {
      [`POST ${PAGE}/video/p/whep`]: () => created("/video/p/whep/abcd"),
      [`DELETE ${PAGE}/video/p/whep/abcd`]: (req) => {
        FakePeerConnection.log.push(req.method);
        return answer();
      },
    },
    t,
  );
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("stop() waits for the DELETE's answer before closing the peer connection", async (t) => {
  let answer!: (r: Response) => void;
  stubDeleteWith(t, () => new Promise<Response>((resolve) => (answer = resolve)));

  const session = await startWhep("/video/p/whep", video);
  const pc = FakePeerConnection.instances.at(-1)!;
  const stopping = session.stop();
  await flush();

  assert.deepEqual(FakePeerConnection.log, ["DELETE"], "the DELETE must be sent first");
  assert.equal(pc.closed, false, "the peer connection closed while the DELETE was still in flight");

  answer(dropped());
  assert.deepEqual(await stopping, { ok: true });
  assert.deepEqual(FakePeerConnection.log, ["DELETE", "close"]);
});

test("a bad answer DELETEs the session before closing the peer connection", async (t) => {
  fakeNetwork(
    {
      [`POST ${PAGE}/video/p/whep`]: () => unreadable("/video/p/whep/leaked"),
      [`DELETE ${PAGE}/video/p/whep/leaked`]: (req) => {
        FakePeerConnection.log.push(req.method);
        return dropped();
      },
    },
    t,
  );

  await assert.rejects(() => startWhep("/video/p/whep", video), /body already consumed/);
  assert.deepEqual(FakePeerConnection.log, ["DELETE", "close"]);
});

test("a DELETE that never answers still closes the peer connection after the cap", async (t) => {
  // Never answers; fakeNetwork rejects it on abort the way the real fetch does.
  stubDeleteWith(t, () => new Promise<Response>(() => {}));
  const session = await startWhep("/video/p/whep", video);
  const pc = FakePeerConnection.instances.at(-1)!;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const stopping = session.stop();
    await flush();
    assert.equal(pc.closed, false);
    mock.timers.tick(3000);
    assert.deepEqual(await stopping, { ok: false });
    assert.equal(pc.closed, true, "a hung DELETE must not hold the peer connection open");
  } finally {
    mock.timers.reset();
  }
});

test("sound is asked for only when the caller wants it", async (t) => {
  fakeNetwork(
    {
      [`POST ${PAGE}/video/p/whep`]: () => created(null),
      [`POST ${PAGE}/video/p-listen/whep`]: () => created(null),
    },
    t,
  );

  await startWhep("/video/p/whep", video);
  assert.deepEqual(FakePeerConnection.instances.at(-1)?.transceivers, ["video"], "a picture-only session asked for audio");
  await startWhep("/video/p-listen/whep", video, { audio: true });
  assert.deepEqual(FakePeerConnection.instances.at(-1)?.transceivers, ["video", "audio"], "a listening session did not ask for audio");
});
