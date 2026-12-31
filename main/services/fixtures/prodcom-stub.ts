// prodcom-stub.ts — a local ProdCom, faithful enough to test the real client
// against.
//
// Everything here was measured against ProdCom 2.3.2 on the LAN before it was
// written, and the two behaviours that matter most are the ones the box gets
// subtly wrong rather than the ones it gets right:
//
//   `?since=` is honoured for `2026-09-11T00:00:00Z` and for the `+00:00` offset
//   form, and SILENTLY IGNORED for `2026-09-11T00:00:00.000Z` — the exact string
//   `Date#toISOString()` produces. Ignored means no error and no warning: the
//   response is the whole history from the oldest row. That is modelled here
//   (see `SECOND_PRECISION_ISO`), and it is what makes the backfill guard fail
//   when the client sends milliseconds.
//
//   The WebSocket heartbeat is `{"type":"ping"}`, not the `{"type":"heartbeat"}`
//   the published spec describes, and it arrives every 30 s whether or not
//   anything is happening. The transcript SSE stream, by contrast, sends nothing
//   at all — 25 minutes held open produced zero bytes.
//
//   A socket that sends the documented `{"type":"subscribe","events":
//   ["transcript"]}` frame can then receive no transcript entry at all, while
//   REST goes on returning the same lines — seven connections over two days on
//   prod, not one transcript frame. Modelled by `subscribeFilterBroken`, and it
//   is what makes the silence guard fail when the client trusts the heartbeat.
//
// The WebSocket framing is hand-rolled (server frames unmasked, client frames
// masked, per RFC 6455) because Node ships a WebSocket client but no server and
// this repo has no `ws` dependency. Only what a test needs is implemented: text
// and close frames, no fragmentation, no extensions, no compression.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as http from "node:http";
import type { Duplex } from "node:stream";

/** RFC 6455's fixed handshake GUID. */
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * The only `since` shapes ProdCom 2.3.2 actually filters on.
 *
 * Whole seconds, `Z` or a `+hh:mm` offset. A fractional-second timestamp does
 * not match, and the box then behaves as though no `since` had been sent.
 */
const SECOND_PRECISION_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/;

/** A row as `GET /api/v1/transcript` returns it. Field names are the spec's. */
export type StubEntry = {
  id: string;
  channelId: string;
  channelName?: string;
  text: string;
  source?: "audio" | "typed" | "automation";
  inProgress?: boolean;
  date: string;
  completeDate?: string;
  hasBeenSeen?: boolean;
  triggeredAutomations?: string[];
};

/** A channel as `GET /api/v1/channels` returns it. */
export type StubChannel = {
  id: string;
  name: string;
  color?: string | null;
  sourceType?: string;
  typingEnabled?: boolean;
  isSelected?: boolean;
  unreadCount?: number;
};

/** A keyword as `GET /api/v1/keywords` and `GET /api/v1/channels/{id}/keywords`
 *  return it. Field names and meanings are the spec's: `text` is a
 *  case-insensitive SUBSTRING, and `isSensitive` is what ProdCom's own UI masks
 *  with asterisks. */
export type StubKeyword = {
  id: string;
  text: string;
  shouldHighlight?: boolean;
  highlightColor?: string | null;
  replacementText?: string | null;
  isSensitive: boolean;
};

export type StubOptions = {
  /** History for `GET /api/v1/transcript`, ascending oldest → newest. */
  entries?: StubEntry[];
  channels?: StubChannel[];
  /** Refuse the WebSocket upgrade, so the client has to fall back to SSE. */
  refuseWebSocket?: boolean;
  /** When set, every request without `Authorization: Bearer <this>` gets a 401. */
  requireBearer?: string;
  /** Reply 500 to `GET /api/v1/channels`. */
  failChannels?: boolean;
  /** Global keywords for `GET /api/v1/keywords`. */
  keywords?: StubKeyword[];
  /** Channel-scoped keywords, by channel id, for
   *  `GET /api/v1/channels/{id}/keywords`. */
  channelKeywords?: Record<string, StubKeyword[]>;
  /**
   * Also put each channel's keywords on its row in `GET /api/v1/channels`.
   *
   * The spec's Channel schema declares a `keywords` array; ProdCom 2.3.2 does
   * not send one (17 live channels, none carrying the key). Off by default so
   * the stub matches the box, on to exercise a spec-compliant build.
   */
  embedKeywordsInChannels?: boolean;
  /** Reply 500 to both keyword endpoints. */
  failKeywords?: boolean;
  /** Reply 500 to `GET /api/v1/transcript`. */
  failTranscript?: boolean;
  /** Reply 500 to `GET /api/v1/transcript/stream` instead of opening it — a box
   *  whose SSE fallback itself is unreachable, distinct from sseCloseImmediately
   *  (which opens the stream and then ends it). */
  failSseStream?: boolean;
  /** Open the SSE stream and immediately end it, so the client keeps
   *  reconnecting — a box whose transcript stream will not stay up. */
  sseCloseImmediately?: boolean;
  /**
   * Deliver transcript frames only to sockets that have NOT sent
   * `{"type":"subscribe",…}`.
   *
   * The shape of the prod failure on ProdCom 2.3.2: the upgrade is accepted, the
   * welcome frame lists the transcript stream, heartbeats arrive every 30 s, and
   * a socket that asked for `["transcript"]` — which is what ProdCom's own
   * OpenAPI document tells a client to send — then receives no transcript entry
   * ever. REST has the same lines throughout. Off by default, because the
   * default stub is a box whose subscribe works.
   */
  subscribeFilterBroken?: boolean;
  /**
   * ProdCom's own wall clock, for every `meta.timestamp` this stub emits.
   *
   * A ProdCom is an appliance and its clock is its own: the Ultritouch panel on
   * this network runs about seven hours fast with no NTP. Anything this app
   * decides by comparing one of ProdCom's timestamps against its own clock is
   * therefore deciding on the difference between two clocks, and a test that
   * leaves them in step cannot see it. Defaults to the host clock, so every
   * existing case is unaffected.
   */
  now?: () => number;
  /**
   * How long to hold a `GET /api/v1/transcript` answer open before sending it,
   * decided per request. Return 0 for no delay.
   *
   * A real read has up to four seconds (getJson's timeout) and the client's
   * reconnect floor is one second, so a socket can drop and be REPLACED while
   * one of these is still in flight. Without a delay a test cannot open that
   * window at all — the stub answers in microseconds. A predicate rather than a
   * flat number because the client has three callers on this endpoint and a test
   * usually wants to slow exactly one of them; the stub stays ignorant of which
   * is which.
   */
  delayTranscriptMs?: (url: URL) => number;
  /**
   * Like `delayTranscriptMs`, but the answer is COMPUTED on arrival and only
   * sent late — what a real box does when it reads its history and the reply
   * is slow getting back. `delayTranscriptMs` computes it when the hold ends,
   * so anything added during the hold is in it; this one's answer describes
   * the moment the request arrived.
   */
  delayTranscriptAnswerMs?: (url: URL) => number;
  /**
   * Like `delayTranscriptMs`, but applied to EVERY request before its own
   * handler runs — channels, keywords, transcript, alike. Independent of
   * `delayTranscriptMs`, which only ever covers `/api/v1/transcript`, so no
   * existing test that sets one is affected by the other. Exists for the same
   * reason: opening a window where a connection can be reconfigured or
   * stopped while a REST read that is not the transcript is still in flight.
   */
  delayRequestMs?: (url: URL) => number;
  /**
   * How long to hold a WebSocket upgrade before answering it, decided per
   * request from its headers. Return 0 for no delay.
   *
   * The client's refused-upgrade probe (see prodcom-service.ts's probeUpgrade)
   * arrives on this same path, named by its User-Agent, and a real one can take
   * seconds. Holding it is what opens the window where a newer attempt comes up
   * while the probe about an older one is still out. Whether to refuse is
   * decided when the request ARRIVES, so a held request is answered the way the
   * box would have answered it then, whatever setRefuseWebSocket() says since.
   */
  delayUpgradeMs?: (headers: http.IncomingHttpHeaders) => number;
  /** Bind to this exact port rather than an ephemeral one — so a test can close
   *  one stub and start another on the same port, simulating a box that dropped
   *  off the network and came back rather than one that changed address. */
  port?: number;
  /**
   * Cap `GET /api/v1/transcript`'s history at this many rows: once it holds
   * this many, appending one more drops the oldest, and `meta.totalCount`
   * reports the capped size rather than growing — what the real box does.
   *
   * Measured on ProdCom 2.3.2 (24 Sep, 21:08–21:10Z): `totalCount` sat at 3001
   * across a two-minute capture while new rows kept arriving at the top of the
   * range and old ones dropped off the bottom. Off by default, so every
   * existing case (an unbounded history) is unaffected. Applied to the seeded
   * `entries` too, so a test can start a box already full.
   */
  rollingWindowCap?: number;
};

export type StubRequest = { method: string; url: string; headers: http.IncomingHttpHeaders };

export type ProdComStub = {
  port: number;
  /** Every request the stub saw, in order, including WebSocket upgrades. */
  requests: StubRequest[];
  /** The url of each held answer (see `delayRequestMs`, `delayTranscriptMs`) at the moment the stub
   *  let it go, in order. A request held and released is in `requests` once, when it arrived. */
  released: string[];
  /** Text frames the client sent over the WebSocket, in order. */
  wsReceived: string[];
  /** How many WebSocket upgrades have been accepted. */
  wsUpgrades: number;
  /** How many of those sockets are still open. A client that stops reading a
   *  socket without closing it leaves this above zero. */
  openWebSockets: number;
  /** How many SSE streams have been opened, total — never decrements. */
  sseOpens: number;
  /** How many SSE streams are open RIGHT NOW. A client that drops one on
   *  purpose (promotion) without destroying the request leaves this above
   *  zero even though sseOpens stopped moving. */
  openSseStreams: number;
  /** Start or stop failing the keyword endpoints AFTER the stub is running, so a
   *  test can drive "the list loaded, then a later read failed" — which is the
   *  only path on which the previously-loaded keywords can be wrongly dropped. */
  setFailKeywords(fail: boolean): void;
  /** Start or stop refusing the WebSocket upgrade AFTER the stub is running — a
   *  ProdCom that was mid-restart and now accepts it, which is the case the
   *  fallback's retry timer exists for. */
  setRefuseWebSocket(refuse: boolean): void;
  /**
   * Append a row to `GET /api/v1/transcript` AFTER the stub is running — what
   * happens on the box when somebody speaks.
   *
   * Seeding a row through `entries` instead puts it in ProdCom's history before
   * the client ever connects, which is a different thing entirely and cannot
   * stand in for it: "a line the socket never delivered" means a line that
   * appeared while the socket was up.
   */
  addEntry(entry: StubEntry): void;
  /** Start or stop failing `GET /api/v1/transcript` AFTER the stub is running,
   *  so a test can let a connection prime and then break the endpoint under it. */
  setFailTranscript(fail: boolean): void;
  /** Start or stop failing `GET /api/v1/transcript/stream` AFTER the stub is
   *  running, so a test can drop a healthy SSE stream into a 500 loop. */
  setFailSseStream(fail: boolean): void;
  /** Send a raw text frame on every open WebSocket. */
  wsSend(text: string): void;
  /** Send ProdCom's heartbeat on every open WebSocket. */
  wsPing(): void;
  /** Send a transcript entry, wrapped the way `wrap` says. */
  wsTranscript(entry: StubEntry, wrap?: "top" | "data"): void;
  /** Push one event down every open SSE stream. */
  sseSend(entry: StubEntry): void;
  /** Drop every open WebSocket without a close frame. */
  wsDropAll(): void;
  /** Destroy every open SSE stream's underlying socket, AFTER its 200 and
   *  whatever has already been sent — a mid-stream body error (client sees
   *  `res.on("error")`, ECONNRESET), not the clean end `close()` sends. */
  sseBreakAll(): void;
  /** Reset every open SSE stream's TCP connection, AFTER its 200 — an RST, not
   *  the FIN sseBreakAll sends. What a box that crashed, or a peer the
   *  keepalive has given up on, looks like: Node reports it on the client's
   *  REQUEST (`req.on("error")`, ECONNRESET), which sseBreakAll never reaches. */
  sseResetAll(): void;
  /** Resolve once at least `n` WebSocket upgrades have been accepted. */
  waitForUpgrades(n: number, timeoutMs?: number): Promise<void>;
  /** Resolve once at least `n` SSE streams have been opened. */
  waitForSse(n: number, timeoutMs?: number): Promise<void>;
  /** Resolve once at least `n` requests match `test`. */
  waitForRequest(test: (r: StubRequest) => boolean, n?: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
};

function encodeTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

/** Pull whole client frames out of `buf`, returning the text ones and the rest. */
function decodeClientFrames(buf: Buffer): { texts: string[]; closed: boolean; rest: Buffer } {
  const texts: string[] = [];
  let closed = false;
  let cursor = buf;
  for (;;) {
    if (cursor.length < 2) break;
    const opcode = cursor[0] & 0x0f;
    const masked = (cursor[1] & 0x80) !== 0;
    let len = cursor[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (cursor.length < 4) break;
      len = cursor.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (cursor.length < 10) break;
      len = Number(cursor.readBigUInt64BE(2));
      offset = 10;
    }
    const maskKey = masked ? cursor.subarray(offset, offset + 4) : null;
    if (masked) offset += 4;
    if (cursor.length < offset + len) break;
    const raw = Buffer.from(cursor.subarray(offset, offset + len));
    if (maskKey) for (let i = 0; i < raw.length; i++) raw[i] ^= maskKey[i % 4];
    cursor = cursor.subarray(offset + len);
    if (opcode === 0x8) closed = true;
    else if (opcode === 0x1) texts.push(raw.toString("utf8"));
  }
  return { texts, closed, rest: cursor };
}

/** `/api/v1/channels/{id}/keywords`, capturing the id. */
const CHANNEL_KEYWORDS = /^\/api\/v1\/channels\/([^/]+)\/keywords$/;

/**
 * The `type` of a client text frame, or null when the frame is not JSON with a
 * string `type`.
 *
 * The failure is RETURNED, not swallowed: a frame this cannot read is simply not
 * a subscribe, which is the only question the one caller asks, and there is no
 * further caller to hand it to.
 */
function clientFrameType(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const type = (parsed as { type?: unknown }).type;
  return typeof type === "string" ? type : null;
}

/**
 * Poll `ready` every 5ms until it's true, or fail the test after `timeoutMs`.
 *
 * Shared by the ProdCom test suites that drive the real client against this
 * stub: each one waits on a condition of the SERVICE (a socket open, a line on
 * the buffer, a report pushed), which the stub has no way to notify on — unlike
 * `until()` above, which is this file's own internal wait for its OWN state and
 * stays private to startProdComStub().
 */
export async function eventually(
  ready: () => boolean,
  what: string | (() => string),
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ready()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out waiting for ${typeof what === "function" ? what() : what}`);
}

export async function startProdComStub(options: StubOptions = {}): Promise<ProdComStub> {
  // Mutable: addEntry() appends to it while the stub is running.
  const entries = [...(options.entries ?? [])];
  const rollingWindowCap = options.rollingWindowCap;
  /** Drop the oldest rows past the cap — what ProdCom itself does once its
   *  rolling window is full. A no-op when no cap is set. */
  const applyRollingWindowCap = (): void => {
    if (rollingWindowCap !== undefined && entries.length > rollingWindowCap) {
      entries.splice(0, entries.length - rollingWindowCap);
    }
  };
  applyRollingWindowCap(); // a test can seed `entries` already past the cap
  const channels = options.channels ?? [];
  const channelKeywords = options.channelKeywords ?? {};
  /** ProdCom's clock, which is not this process's — see StubOptions.now. */
  const peerNow = (): string => new Date(options.now ? options.now() : Date.now()).toISOString();
  const requests: StubRequest[] = [];
  const released: string[] = [];
  const wsReceived: string[] = [];
  const sockets = new Set<Duplex>();
  /** Sockets that have sent a subscribe frame — see `subscribeFilterBroken`. */
  const subscribed = new Set<Duplex>();
  const sseStreams = new Set<http.ServerResponse>();
  const open = new Set<import("node:net").Socket>();

  const state = {
    wsUpgrades: 0,
    sseOpens: 0,
    failKeywords: options.failKeywords === true,
    refuseWebSocket: options.refuseWebSocket === true,
    failTranscript: options.failTranscript === true,
    failSseStream: options.failSseStream === true,
  };
  /** Responses already held once by `transcriptDelayMs`. */
  const held = new WeakSet<http.ServerResponse>();
  const waiters: (() => void)[] = [];
  const notify = () => {
    for (const w of waiters.splice(0)) w();
  };

  const authorized = (headers: http.IncomingHttpHeaders): boolean =>
    !options.requireBearer || headers["authorization"] === `Bearer ${options.requireBearer}`;

  const server = http.createServer((req, res) => {
    // On arrival, and only once: a held answer (see delayTranscriptMs and
    // delayRequestMs) re-enters this handler, and counting it twice would tell
    // a test two reads happened where one did.
    const alreadyHeld = held.has(res);
    if (!alreadyHeld) {
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", headers: req.headers });
      notify();
    } else {
      released.push(req.url ?? "");
    }
    const url = new URL(req.url ?? "/", "http://stub");

    if (!alreadyHeld && options.delayRequestMs) {
      const delay = options.delayRequestMs(url);
      if (delay > 0) {
        held.add(res);
        const timer = setTimeout(() => server.emit("request", req, res), delay);
        timer.unref?.();
        return;
      }
    }

    if (!authorized(req.headers)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "bad key" } }));
      return;
    }

    if (url.pathname === "/api/v1/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: { version: "2.3.2", platform: "stub", channelCount: channels.length },
          meta: { timestamp: peerNow() },
        }),
      );
      return;
    }

    if (url.pathname === "/api/v1/channels") {
      if (options.failChannels) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "nope" } }));
        return;
      }
      const rows = options.embedKeywordsInChannels
        ? channels.map((c) => ({ ...c, keywords: channelKeywords[c.id] ?? [] }))
        : channels;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: rows, meta: { timestamp: peerNow() } }));
      return;
    }

    if (url.pathname === "/api/v1/keywords" || CHANNEL_KEYWORDS.test(url.pathname)) {
      if (state.failKeywords) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "nope" } }));
        return;
      }
      const scoped = CHANNEL_KEYWORDS.exec(url.pathname);
      const data = scoped ? (channelKeywords[decodeURIComponent(scoped[1]!)] ?? []) : (options.keywords ?? []);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data, meta: { timestamp: peerNow() } }));
      return;
    }

    if (url.pathname === "/api/v1/transcript") {
      // Marked per response, not by a counter: re-emitting the request runs this
      // handler again, so anything shared would hold the same answer for ever.
      const delay = held.has(res) ? 0 : (options.delayTranscriptMs?.(url) ?? 0);
      if (delay > 0) {
        held.add(res);
        const timer = setTimeout(() => server.emit("request", req, res), delay);
        timer.unref?.();
        return;
      }
      if (state.failTranscript) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "nope" } }));
        return;
      }
      // ProdCom clamps limit to 200 and defaults it to 50; offset defaults to 0.
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 50) || 50, 200);
      const offset = Math.max(Number(url.searchParams.get("offset") ?? 0) || 0, 0);
      const since = url.searchParams.get("since");
      // The whole point of the stub: a `since` the box cannot parse is DROPPED,
      // not rejected, and the caller silently gets the oldest page of everything.
      const filtered =
        since && SECOND_PRECISION_ISO.test(since)
          ? entries.filter((e) => Date.parse(e.date) > Date.parse(since))
          : entries;
      const page = filtered.slice(offset, offset + limit);
      const body = JSON.stringify({
        data: page,
        meta: {
          timestamp: peerNow(),
          totalCount: filtered.length,
          hasMore: offset + page.length < filtered.length,
        },
      });
      const answerIn = options.delayTranscriptAnswerMs?.(url) ?? 0;
      const answer = (): void => {
        if (res.destroyed) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(body);
      };
      if (answerIn > 0) {
        const timer = setTimeout(answer, answerIn);
        timer.unref?.();
      } else {
        answer();
      }
      return;
    }

    if (url.pathname === "/api/v1/transcript/stream") {
      if (state.failSseStream) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "nope" } }));
        return;
      }
      state.sseOpens++;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      if (options.sseCloseImmediately) {
        res.end();
        notify();
        return;
      }
      // Flush now. Node holds response headers until the first write, and this
      // stream may legitimately write nothing for hours — which is the whole
      // problem with the endpoint — so without this the client never sees the
      // 200 and never gets as far as priming from REST.
      res.flushHeaders();
      sseStreams.add(res);
      res.on("close", () => sseStreams.delete(res));
      notify();
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: url.pathname } }));
  });

  server.on("connection", (socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
  });

  server.on("upgrade", (req, socket: Duplex) => {
    requests.push({ method: req.method ?? "GET", url: req.url ?? "", headers: req.headers });
    notify();
    const refuse = state.refuseWebSocket;
    const delay = options.delayUpgradeMs?.(req.headers) ?? 0;
    if (delay > 0) {
      const timer = setTimeout(() => answerUpgrade(req, socket, refuse), delay);
      timer.unref?.();
      return;
    }
    answerUpgrade(req, socket, refuse);
  });

  function answerUpgrade(req: http.IncomingMessage, socket: Duplex, refuse: boolean): void {
    if (socket.destroyed) return;
    const url = new URL(req.url ?? "/", "http://stub");

    if (refuse || url.pathname !== "/api/v1/ws") {
      socket.write("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!authorized(req.headers)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    state.wsUpgrades++;

    // Annotated: subarray() yields Buffer<ArrayBufferLike>, which will not assign
    // back into the Buffer<ArrayBuffer> that Buffer.alloc() infers.
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      const { texts, closed, rest } = decodeClientFrames(pending);
      pending = rest;
      for (const t of texts) {
        wsReceived.push(t);
        if (clientFrameType(t) === "subscribe") subscribed.add(socket);
      }
      if (texts.length) notify();
      if (closed) {
        sockets.delete(socket);
        subscribed.delete(socket);
        socket.destroy();
      }
    });
    socket.on("close", () => {
      sockets.delete(socket);
      subscribed.delete(socket);
    });
    socket.on("error", () => {
      sockets.delete(socket);
      subscribed.delete(socket);
    });

    // ProdCom sends this immediately on upgrade, before any subscribe arrives.
    socket.write(
      encodeTextFrame(
        JSON.stringify({
          type: "welcome",
          streams: ["transcript", "status", "automation", "activity"],
          message: "Connected to ProdCom WebSocket API",
        }),
      ),
    );
    notify();
  }

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  const wsSend = (text: string): void => {
    const frame = encodeTextFrame(text);
    for (const s of sockets) s.write(frame);
  };

  const until = (ready: () => boolean, label: string, timeoutMs: number): Promise<void> =>
    new Promise((resolve, reject) => {
      if (ready()) return resolve();
      const timer = setTimeout(() => reject(new Error(`prodcom stub: timed out waiting for ${label}`)), timeoutMs);
      const check = () => {
        if (!ready()) {
          waiters.push(check);
          return;
        }
        clearTimeout(timer);
        resolve();
      };
      waiters.push(check);
    });

  return {
    port,
    requests,
    released,
    wsReceived,
    get wsUpgrades() {
      return state.wsUpgrades;
    },
    get openWebSockets() {
      return sockets.size;
    },
    get sseOpens() {
      return state.sseOpens;
    },
    get openSseStreams() {
      return sseStreams.size;
    },
    wsSend,
    setFailKeywords: (fail: boolean) => {
      state.failKeywords = fail;
    },
    setRefuseWebSocket: (refuse: boolean) => {
      state.refuseWebSocket = refuse;
    },
    addEntry: (entry: StubEntry) => {
      entries.push(entry);
      applyRollingWindowCap();
      notify();
    },
    setFailTranscript: (fail: boolean) => {
      state.failTranscript = fail;
    },
    setFailSseStream: (fail: boolean) => {
      state.failSseStream = fail;
    },
    wsPing: () => wsSend(JSON.stringify({ type: "ping" })),
    wsTranscript: (entry, wrap = "data") => {
      const text = JSON.stringify(
        wrap === "top" ? { type: "transcript", ...entry } : { type: "transcript", data: entry },
      );
      const frame = encodeTextFrame(text);
      for (const s of sockets) {
        // The vendor bug: a socket that ASKED for the transcript stream is the
        // one that does not get it.
        if (options.subscribeFilterBroken && subscribed.has(s)) continue;
        s.write(frame);
      }
    },
    sseSend: (entry) => {
      for (const s of sseStreams) s.write(`data: ${JSON.stringify(entry)}\n\n`);
    },
    wsDropAll: () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      subscribed.clear();
    },
    sseBreakAll: () => {
      for (const s of sseStreams) s.destroy();
      sseStreams.clear();
    },
    sseResetAll: () => {
      for (const s of sseStreams) s.socket?.resetAndDestroy();
      sseStreams.clear();
    },
    waitForUpgrades: (n, timeoutMs = 4000) => until(() => state.wsUpgrades >= n, `${n} websocket upgrade(s)`, timeoutMs),
    waitForSse: (n, timeoutMs = 4000) => until(() => state.sseOpens >= n, `${n} SSE stream(s)`, timeoutMs),
    waitForRequest: (test, n = 1, timeoutMs = 4000) =>
      until(() => requests.filter(test).length >= n, `${n} matching request(s)`, timeoutMs),
    close: async () => {
      for (const s of sockets) s.destroy();
      for (const s of sseStreams) s.end();
      for (const s of open) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
