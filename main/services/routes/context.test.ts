import { strict as assert } from "node:assert";
import type * as http from "node:http";
import { Readable } from "node:stream";
import { mock, test } from "node:test";

import {
  MAX_JSON_BODY_BYTES,
  MAX_UPLOAD_BODY_BYTES,
  error,
  json,
  queryNumber,
  readBody,
  readBodyOrEmpty,
  readBodyTolerant,
  readJsonObject,
  readRawBody,
} from "./context.js";
import { callRoute } from "./route-harness.js";

// ── The harness itself ─────────────────────────────────────────────────────
// If these fail every route test below is meaningless, so they come first.

test("the harness reports a handler that responded", async () => {
  const out = await callRoute(async ({ res }) => json(res, { ok: true }), "/x");
  assert.equal(out.responded, true);
  assert.equal(out.status, 200);
  assert.deepEqual(out.json, { ok: true });
});

test("the harness reports a handler that fell through", async () => {
  // The dispatcher reads headersSent to decide whether to try the next module.
  const out = await callRoute(async () => {}, "/x");
  assert.equal(out.responded, false, "an untouched response must not look handled");
  assert.equal(out.status, null);
});

test("headersSent flips only once the handler writes", async () => {
  await callRoute(async ({ res }) => {
    assert.equal(res.headersSent, false, "not sent before writing");
    json(res, {});
    assert.equal(res.headersSent, true, "sent after writing");
  }, "/x");
});

// ── json / error ───────────────────────────────────────────────────────────

test("json defaults to 200 and declares its content type", async () => {
  const out = await callRoute(async ({ res }) => json(res, { a: 1 }), "/x");
  assert.equal(out.status, 200);
  assert.equal(out.headers["Content-Type"], "application/json");
  assert.deepEqual(out.json, { a: 1 });
});

test("json carries an explicit status", async () => {
  const out = await callRoute(async ({ res }) => json(res, { a: 1 }, 201), "/x");
  assert.equal(out.status, 201);
});

test("error is a 400 by default, shaped { error }", async () => {
  const out = await callRoute(async ({ res }) => error(res, "nope"), "/x");
  assert.equal(out.status, 400);
  assert.deepEqual(out.json, { error: "nope" });
});

test("error carries an explicit status", async () => {
  const out = await callRoute(async ({ res }) => error(res, "gone", 404), "/x");
  assert.equal(out.status, 404);
  assert.deepEqual(out.json, { error: "gone" });
});

test("error carries a machine-readable code when given one", async () => {
  const out = await callRoute(async ({ res }) => error(res, "still recording", 409, "live"), "/x");
  assert.equal(out.status, 409);
  assert.deepEqual(out.json, { error: "still recording", code: "live" });
});

test("error omits code entirely when none is given — no bare `code: undefined` on the wire", async () => {
  const out = await callRoute(async ({ res }) => error(res, "nope", 400), "/x");
  assert.deepEqual(out.json, { error: "nope" });
  assert.equal(Object.hasOwn(out.json as object, "code"), false);
});

test("a null body serialises rather than throwing", async () => {
  const out = await callRoute(async ({ res }) => json(res, null), "/x");
  assert.equal(out.status, 200);
  assert.equal(out.body, "null");
});

// ── readBody ───────────────────────────────────────────────────────────────

test("a JSON body round-trips", async () => {
  const out = await callRoute(
    async ({ req, res }) => json(res, await readBody(req)),
    "/x",
    { method: "POST", body: { name: "display-1", n: 2 } },
  );
  assert.deepEqual(out.json, { name: "display-1", n: 2 });
});

test("an empty body reads as {} rather than throwing", async () => {
  // Routes check `typeof body.x`, so this must be an object, not undefined.
  const out = await callRoute(
    async ({ req, res }) => json(res, await readBody(req)),
    "/x",
    { method: "POST" },
  );
  assert.deepEqual(out.json, {});
});

test("malformed JSON rejects, and does so before any handler logic runs", async () => {
  // The route's own try/catch turns this into a 400; what matters here is that
  // readBody refuses rather than handing back a half-parsed object.
  const out = await callRoute(
    async ({ req, res }) => {
      try {
        await readBody(req);
        json(res, { reached: true });
      } catch (e) {
        error(res, (e as Error).message);
      }
    },
    "/x",
    { method: "POST", raw: "{ not json" },
  );
  assert.equal(out.status, 400);
  assert.match(String((out.json as { error: string }).error), /Invalid JSON/);
});

test("a JSON array body is preserved as an array", async () => {
  const out = await callRoute(
    async ({ req, res }) => json(res, await readBody(req)),
    "/x",
    { method: "POST", body: [1, 2, 3] },
  );
  assert.deepEqual(out.json, [1, 2, 3]);
});

test("a __proto__ payload reaches a route as an own key, without polluting", async () => {
  // Both halves matter, and the second is the surprising one.
  //
  // JSON.parse does not run the __proto__ setter, so Object.prototype is safe —
  // parsing a hostile body cannot itself pollute anything.
  //
  // But the key IS an own property of the result. So any route that forwards a
  // parsed body onward — spreading it, or using its keys to index a map — hands
  // "__proto__" to whatever it calls. That is exactly how POST /api/slots reached
  // slotsStore, and why the guard lives at the store rather than here.
  const out = await callRoute(
    async ({ req, res }) => {
      const body = (await readBody(req)) as Record<string, unknown>;
      json(res, {
        polluted: ({} as Record<string, unknown>).injected ?? null,
        ownKeys: Object.keys(body),
        hasOwnProto: Object.prototype.hasOwnProperty.call(body, "__proto__"),
      });
    },
    "/x",
    { method: "POST", raw: '{"__proto__":{"injected":"yes"},"a":1}' },
  );
  const got = out.json as { polluted: unknown; ownKeys: string[]; hasOwnProto: boolean };
  assert.equal(got.polluted, null, "Object.prototype must be untouched by parsing");
  assert.equal(got.hasOwnProto, true, "but __proto__ does arrive as an own key");
  assert.deepEqual(got.ownKeys.sort(), ["__proto__", "a"]);
});

// ── readRawBody ────────────────────────────────────────────────────────────

test("raw bytes survive unparsed, for uploads", async () => {
  const out = await callRoute(
    async ({ req, res }) => {
      const bytes = await readRawBody(req);
      json(res, { length: bytes.length, first: bytes[0] });
    },
    "/x",
    { method: "POST", raw: "PNG-ish" },
  );
  assert.deepEqual(out.json, { length: 7, first: "P".charCodeAt(0) });
});

test("an empty raw body is a zero-length array, not a throw", async () => {
  const out = await callRoute(
    async ({ req, res }) => json(res, { length: (await readRawBody(req)).length }),
    "/x",
    { method: "POST" },
  );
  assert.deepEqual(out.json, { length: 0 });
});

// A body is held once. Read as chunks, joined, copied into a Uint8Array and
// copied again into a Buffer for its text, an upload at the 128 MB cap cost three
// to four times that at its peak, on a Pi. A heap reading cannot show a peak that
// lives for one synchronous step, so the seam is the calls themselves: every
// buffer at least `size` bytes long that Buffer or a typed array allocates or
// copies while the reader runs (the Uint8Array constructor included), by the
// call that made it. A call made inside
// another (Buffer.concat allocating its result) is the outer call's.
type Made = { readonly list: string[]; restore(): void };
function recordBigBuffers(size: number): Made {
  const list: string[] = [];
  const typedArray = Object.getPrototypeOf(Uint8Array) as { from: (...a: unknown[]) => unknown; prototype: { slice: (...a: unknown[]) => unknown } };
  const hooks: Array<[object, string, string]> = [
    [Buffer, "alloc", "Buffer.alloc"],
    [Buffer, "allocUnsafe", "Buffer.allocUnsafe"],
    [Buffer, "allocUnsafeSlow", "Buffer.allocUnsafeSlow"],
    [Buffer, "concat", "Buffer.concat"],
    [Buffer, "from", "Buffer.from"],
    [Buffer, "copyBytesFrom", "Buffer.copyBytesFrom"],
    [typedArray, "from", "Uint8Array.from"],
    [typedArray.prototype, "slice", "Uint8Array.prototype.slice"],
    [Buffer.prototype, "slice", "Buffer.prototype.slice"],
    // A copy can leave as a bare ArrayBuffer, wrapped afterwards in a view.
    [ArrayBuffer.prototype, "slice", "ArrayBuffer.prototype.slice"],
    [globalThis, "structuredClone", "structuredClone"],
  ];
  let depth = 0;
  const mocks = hooks.map(([owner, key, name]) => {
    const real = (owner as Record<string, (...a: unknown[]) => unknown>)[key];
    return mock.method(owner as Record<string, (...a: unknown[]) => unknown>, key, function (this: unknown, ...args: unknown[]) {
      depth++;
      let out: unknown;
      try {
        out = real.apply(this, args);
      } finally {
        depth--;
      }
      // Buffer.from of a string is the text going in, not the body copied.
      const copied = !(name === "Buffer.from" && typeof args[0] === "string");
      // Buffer.prototype.slice is a view, so only its typed-array namesake copies.
      const isCopy = name !== "Buffer.prototype.slice";
      if (depth === 0 && copied && isCopy && (out instanceof Uint8Array || out instanceof ArrayBuffer) && out.byteLength >= size) list.push(`${name} ${out.byteLength}`);
      return out;
    });
  });
  // `new Uint8Array(body)` copies too, and a constructor cannot be mocked: the
  // global is swapped for a proxy that records it. Buffer's own code holds its
  // own reference, so only code naming the global goes through this.
  const RealUint8Array = globalThis.Uint8Array;
  globalThis.Uint8Array = new Proxy(RealUint8Array, {
    construct(target, args, newTarget) {
      const out = Reflect.construct(target, args, newTarget) as Uint8Array;
      // Over an ArrayBuffer it is a view, not a copy.
      if (depth === 0 && !(args[0] instanceof ArrayBuffer) && out.byteLength >= size) list.push(`new Uint8Array ${out.byteLength}`);
      return out;
    },
  });
  return {
    list,
    restore: () => {
      globalThis.Uint8Array = RealUint8Array;
      mocks.forEach((m) => m.mock.restore());
    },
  };
}

async function wholeBodyBuffers(body: string, headers: Record<string, string>, read: (req: http.IncomingMessage) => Promise<unknown>): Promise<string[]> {
  const bytes = Buffer.from(body);
  const chunks: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += 64 * 1024) chunks.push(bytes.subarray(at, at + 64 * 1024));
  const req = Object.assign(Readable.from(chunks), { headers }) as unknown as http.IncomingMessage;
  const made = recordBigBuffers(bytes.length);
  try {
    await read(req);
  } finally {
    made.restore();
  }
  return made.list;
}

test("a body that declares its size is read into one buffer, with no whole-body copy", async () => {
  const body = JSON.stringify({ a: "x".repeat(4 * 1024 * 1024) });
  const n = Buffer.byteLength(body);
  const headers = { "content-length": String(n) };
  assert.deepEqual(await wholeBodyBuffers(body, headers, (req) => readRawBody(req)), [`Buffer.allocUnsafe ${n}`]);
  assert.deepEqual(await wholeBodyBuffers(body, headers, (req) => readBody(req)), [`Buffer.allocUnsafe ${n}`], "readBody copied the bytes again on the way to its text");
});

test("a chunked body, which declares no size, is joined once", async () => {
  const body = JSON.stringify({ a: "x".repeat(4 * 1024 * 1024) });
  const n = Buffer.byteLength(body);
  assert.deepEqual(await wholeBodyBuffers(body, {}, (req) => readRawBody(req)), [`Buffer.concat ${n}`]);
  assert.deepEqual(await wholeBodyBuffers(body, {}, (req) => readBody(req)), [`Buffer.concat ${n}`]);
});

// RSS cannot show this either: on macOS the untouched pages of an allocUnsafe are
// never committed, so the reservation is visible only as the allocation itself.
test("a declared size with no body behind it reserves nothing large", async () => {
  // Eight connections each declare 16 MB and send one byte, then hold.
  const reqs = Array.from({ length: 8 }, () => {
    const stream = new Readable({ read() {} });
    stream.push(Buffer.from("x"));
    return Object.assign(stream, { headers: { "content-length": String(16 * 1024 * 1024) } });
  });
  const made = recordBigBuffers(1024 * 1024);
  const reads = reqs.map((req) => readRawBody(req as unknown as http.IncomingMessage).catch(() => null));
  try {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  } finally {
    made.restore();
    for (const req of reqs) req.destroy();
    await Promise.all(reads);
  }
  assert.deepEqual(made.list, [], "a header alone reserved a buffer of the declared size");
});

// Held as chunks until half is here, moved into the one buffer, then read into it.
test("a body that declares its size arrives byte for byte", async () => {
  const sent = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251));
  const req = Object.assign(Readable.from([sent.subarray(0, 70_000), sent.subarray(70_000, 140_000), sent.subarray(140_000, 200_000), sent.subarray(200_000)]), {
    headers: { "content-length": String(sent.length) },
  }) as unknown as http.IncomingMessage;
  assert.ok(sent.equals(await readRawBody(req)));
});

// Reserved once half has arrived, so what is held stays within twice what was
// received: one byte short of half reserves nothing, the byte that makes half
// reserves the one buffer.
test("a declared body is reserved at half, not before and not after", async () => {
  const declared = 16 * 1024 * 1024;
  const stream = new Readable({ read() {} });
  const req = Object.assign(stream, { headers: { "content-length": String(declared) } }) as unknown as http.IncomingMessage;
  const almostHalf = Buffer.alloc(declared / 2 - 1, 1);
  const lastByte = Buffer.from([2]);
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  const made = recordBigBuffers(declared);
  const read = readRawBody(req).catch(() => null);
  try {
    stream.push(almostHalf);
    await settle();
    assert.deepEqual(made.list, [], "reserved before half had arrived");
    stream.push(lastByte);
    await settle();
    assert.deepEqual(made.list, [`Buffer.allocUnsafe ${declared}`], "half had arrived and the body was not reserved once");
  } finally {
    made.restore();
    stream.destroy();
    await read;
  }
});

function chunkedRequest(sent: Buffer, headers: Record<string, string>): http.IncomingMessage {
  const chunks: Buffer[] = [];
  for (let at = 0; at < sent.length; at += 64 * 1024) chunks.push(sent.subarray(at, at + 64 * 1024));
  return Object.assign(Readable.from(chunks), { headers }) as unknown as http.IncomingMessage;
}

// The declared size is checked against the route's limit before anything is
// reserved. Without that check the body would be reserved at its declared size
// once half had arrived, a buffer larger than the route allows.
test("a declared size over the limit answers 413 and reserves nothing as large as the limit", async () => {
  const limit = 1024 * 1024;
  const sent = Buffer.alloc(limit + 1, 1);
  const req = chunkedRequest(sent, { "content-length": String(limit + 1) });
  const made = recordBigBuffers(limit);
  let status: number | undefined;
  try {
    await readRawBody(req, limit).catch((err: { status?: number }) => {
      status = err.status;
    });
  } finally {
    made.restore();
  }
  assert.equal(status, 413, "a body declared over the limit was read");
  assert.deepEqual(made.list, [], "a body declared over the limit was reserved");
});

// The bytes are copied into a buffer of the declared size, so a sender that goes
// past its own header is refused rather than read off the end of it.
test("a body that sends more than it declared is refused at the declared size", async () => {
  const req = chunkedRequest(Buffer.alloc(200, 1), { "content-length": "100" });
  let status: number | undefined;
  const out = await readRawBody(req, 4096).catch((err: { status?: number }) => {
    status = err.status;
    return null;
  });
  assert.equal(out, null, `a body past its declared size was read as ${out?.length} bytes`);
  assert.equal(status, 413);
  const large = chunkedRequest(Buffer.alloc(300_000, 1), { "content-length": "200000" });
  await assert.rejects(readRawBody(large, 1024 * 1024), { status: 413 }, "a large body past its declared size was read");
});

// ── The context the dispatcher builds ──────────────────────────────────────

test("pathname excludes the query string, and url carries it", async () => {
  const out = await callRoute(
    async ({ pathname, url, res }) => json(res, { pathname, q: url.searchParams.get("token") }),
    "/log?token=abc123",
  );
  assert.deepEqual(out.json, { pathname: "/log", q: "abc123" });
});

test("the method reaches the handler upper-cased", async () => {
  const out = await callRoute(
    async ({ method, res }) => json(res, { method }),
    "/x",
    { method: "post" },
  );
  assert.deepEqual(out.json, { method: "POST" });
});

test("an encoded path segment is not decoded into a new path", async () => {
  // %2F must not become a separator, or a route regex could match a segment the
  // client never actually asked for.
  const out = await callRoute(
    async ({ pathname, res }) => json(res, { pathname }),
    "/api/integrations/a%2Fb/enabled",
  );
  assert.equal((out.json as { pathname: string }).pathname, "/api/integrations/a%2Fb/enabled");
});

// ── Body size limits ───────────────────────────────────────────────────────
//
// The app has no auth by design (LAN-trusted), and a curl POST sends no Origin
// so the cross-origin write gate does not apply to it either. Neither reader had
// a ceiling, so `curl -X POST --data-binary @big.bin` accumulated until the heap
// died — taking every stage display with it and losing whatever the recorders
// had not yet flushed.

test("a JSON body over the limit is refused, not accumulated", async () => {
  const out = await callRoute(
    async ({ req, res }) => {
      try {
        await readBody(req, 64);
        json(res, { ok: true });
      } catch (err) {
        json(res, { status: (err as { status?: number }).status ?? 500 }, 413);
      }
    },
    "/x",
    { method: "POST", raw: "x".repeat(4096) },
  );
  assert.equal(out.status, 413);
  assert.deepEqual(out.json, { status: 413 });
});

test("a raw body over the limit is refused, not accumulated", async () => {
  const out = await callRoute(
    async ({ req, res }) => {
      try {
        await readRawBody(req, 64);
        json(res, { ok: true });
      } catch (err) {
        json(res, { status: (err as { status?: number }).status ?? 500 }, 413);
      }
    },
    "/x",
    { method: "POST", raw: "y".repeat(4096) },
  );
  assert.equal(out.status, 413);
});

test("a body inside the limit is unaffected", async () => {
  const out = await callRoute(
    async ({ req, res }) => json(res, { length: (await readRawBody(req, 4096)).length }),
    "/x",
    { method: "POST", raw: "z".repeat(100) },
  );
  assert.deepEqual(out.json, { length: 100 });
});

test("the default limits are what the routes actually get", async () => {
  // A regression here would silently restore the unbounded behaviour.
  assert.ok(MAX_JSON_BODY_BYTES > 0 && MAX_JSON_BODY_BYTES <= 16 * 1024 * 1024);
  assert.ok(MAX_UPLOAD_BODY_BYTES >= MAX_JSON_BODY_BYTES, "an upload may be larger than JSON");
});

test("a body that is not JSON rejects with a status of 400, so no route has to catch it to answer 400", async () => {
  // handlerErrorStatus answers 500 for an error that declares no status, and many
  // routes read the body with a bare `await readBody(req)`.
  const out = await callRoute(
    async ({ req, res }) => {
      try {
        await readBody(req);
      } catch (e) {
        json(res, { status: (e as { status?: number }).status });
      }
    },
    "/x",
    { method: "POST", raw: "{ not json" },
  );
  assert.equal((out.json as { status: number }).status, 400);
});

test("readJsonObject refuses null, an array and a scalar with a status of 400", async () => {
  for (const raw of ["null", "[1]", "5", '"x"']) {
    await assert.rejects(
      callRoute(async ({ req }) => void (await readJsonObject(req)), "/x", { method: "POST", raw }),
      (e: unknown) => (e as { status?: number }).status === 400,
      raw,
    );
  }
  const ok = await callRoute(async ({ req, res }) => json(res, await readJsonObject(req)), "/x", { method: "POST", body: { a: 1 } });
  assert.deepEqual(ok.json, { a: 1 });
});

test("readBodyOrEmpty reads only an object; readBodyTolerant keeps an array an array", async () => {
  const via = async (read: typeof readBodyOrEmpty | typeof readBodyTolerant, raw: string) =>
    (await callRoute(async ({ req, res }) => json(res, { v: await read(req) }), "/x", { method: "POST", raw })).json;
  assert.deepEqual(await via(readBodyOrEmpty, "[1]"), { v: {} });
  assert.deepEqual(await via(readBodyOrEmpty, "5"), { v: {} });
  assert.deepEqual(await via(readBodyOrEmpty, "{ not json"), { v: {} });
  assert.deepEqual(await via(readBodyOrEmpty, '{"a":1}'), { v: { a: 1 } });
  assert.deepEqual(await via(readBodyTolerant, "[1]"), { v: [1] });
  assert.deepEqual(await via(readBodyTolerant, "null"), { v: {} });
});

// ── queryNumber ─────────────────────────────────────────────────────────────
// One reading of a numeric query parameter. `Number("")` is 0, which made a bare
// `?since=` a position in one route and "not given" in another.

test("queryNumber reads a number, and null for absent, empty, blank or not a number", () => {
  const q = (search: string) => queryNumber(new URL(`http://x/api${search}`), "n");
  assert.equal(q("?n=12"), 12);
  assert.equal(q("?n=0"), 0);
  assert.equal(q("?n=-4"), -4);
  assert.equal(q("?n=0.5"), 0.5);
  assert.equal(q("?n=%2012%20"), 12);
  for (const search of ["", "?n=", "?n=%20%20", "?n=banana", "?n=Infinity", "?n=NaN", "?m=3"]) {
    assert.equal(q(search), null, search);
  }
});
