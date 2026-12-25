// fake-network.ts — the one stand-in for fetch in a test.
//
// The routes, and what each one answers, are written in the test. This owns what
// never varies: matching a request to its route, recording it, refusing one no route
// answers, and putting the real fetch back.
//
//   const net = fakeNetwork({
//     "GET /api/patch": () => FILE,
//     "POST /api/boards": (req) => reply(409, { error: `no ${(req.body as Board).name}` }),
//     "GET /api/plans?serviceTypeId": (req) => plansOf(req.query.get("serviceTypeId")),
//     "GET /api/state": () => { throw new TypeError("fetch failed"); },
//   });
//   …
//   assert.equal(net.sent("GET /api/patch").length, 1);
//
// EVERY REQUEST IS RECORDED, in full and in order: the page's log lines, its channel
// reports and the ones no route answers too, all but one fetch throws on. A test reads
// the part it needs.
//
// AN UNEXPECTED REQUEST FAILS THE TEST. Rejecting is not enough: the app catches a
// failed read and draws on, so the test passes. The request is remembered too, and
// the test it was sent in fails when it ends; one sent when no test is running fails
// the next test, or the file. A test about a route that is missing or down declares it,
// as a route that throws. (So a bug in a route's own function reads as a dead network.)
// So does one that fetch would send wrongly: a path with no leading "/", which goes to
// a different address from each page, a method like "patch", which fetch leaves in lower
// case and a server refuses, an object for a body, which goes out as "[object Object]", or
// a GET with a body, which fetch throws on.
//
// SO DOES ONE WITH A PARAMETER MISSING, OR ONE TOO MANY. A route names the parameters its
// request carries, and not their values: the server often answers 400 without one, or sends
// far more than was wanted. Two requests that differ in their parameters are two routes. A
// test about a value reads it: `net.sent("GET /api/plans?serviceTypeId")[0].query`.
//
// No DOM and no Testing Library here (its `screen` binds to `document` when first
// imported): main, renderer and scripts tests all import this.

import { afterEach, type SuiteContext, type TestContext } from "node:test";

/** One POST to /api/log/client, as logToServer sent it. */
export interface ClientLogLine {
  tag: string;
  message: string;
}

/** A response with `status` and a JSON body, which can be read any number of times.
 *  Each read parses its own copy, as each real answer does: one shared object hides
 *  a page that changes what it was given. */
export function reply(status: number, json: unknown) {
  let text: string;
  try {
    text = JSON.stringify(json) ?? "";
  } catch (e) {
    return refuse(`answer, which no server can send: ${(e as Error).message}`);
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? "OK" : "Error",
    headers: new Headers({ "content-type": "application/json" }),
    json: async (): Promise<unknown> => JSON.parse(text),
    text: async () => text,
    arrayBuffer: () => new Response(text).arrayBuffer(),
    blob: () => new Response(text).blob(),
    get body() {
      return text === "" ? null : new Response(text).body;
    },
  };
}

/** A 200 whose body is `json`. */
export function ok(json: unknown) {
  return reply(200, json);
}

/** One request, as a route's function is handed it and as the test reads it back. */
export interface FakeRequest {
  method: string;
  /** The URL as it was asked for. */
  url: string;
  /** Its path alone: no origin, no query. */
  path: string;
  query: URLSearchParams;
  /** A JSON body parsed, any other body as it was sent. */
  body: unknown;
  headers: Headers;
  signal: AbortSignal | undefined;
  /** What was handed to fetch, for a test about how the request was made. */
  init: RequestInit | undefined;
  /** The key of the route it matched, or null when none did. */
  route: string | null;
}

/** What a route answers: a 200 JSON body, or a function returning that body, a
 *  `reply()` or a real Response, or a promise of one. A promise the test settles
 *  holds the answer; a throw fails the read, as a dead network does. */
export type Route = ((req: FakeRequest) => unknown) | object | string | number | boolean | null;

export interface FakeNetwork {
  /** Every request, in order. Emptied with `.length = 0`; the two below read from it. */
  readonly requests: FakeRequest[];
  /** The ones a route matched, by its key in the table. */
  sent(route: string): FakeRequest[];
  /** The lines the page sent to /log. */
  readonly logs: ClientLogLine[];
}

/** What a page sends whatever is on it, at times no test controls: its log lines, and
 *  its channel report 200 ms after a subscribe. Answered here so that no test has to
 *  declare them; one that does declare one answers it itself. */
const PLUMBING: Record<string, Route> = {
  "POST /api/events/subscribe": {},
  "POST /api/log/client": {},
};

const isResponse = (v: unknown): boolean => typeof v === "object" && v !== null && "status" in v && typeof (v as { json?: unknown }).json === "function";

/** The names of a request's parameters, as a key ends with them. */
const named = (names: Iterable<string>): string => [...new Set(names)].sort().map((name, i) => (i === 0 ? "?" : "&") + name).join("");

/** `METHOD /path`, or `METHOD https://host/path` for a request to another host, where
 *  a `:name` segment is any one segment; then `?name&name` for the parameters it carries. */
function parsedKey(key: string): { target: string; names: string; matches: (target: string) => boolean } {
  const [, target, , names] = /^([A-Z]+ (https?:\/\/[^/?#\s]+)?\/[^?#\s]*)(?:\?([^=&#\s]+(?:&[^=&#\s]+)*))?$/.exec(key) ?? [];
  if (target === undefined) {
    throw new Error(`fakeNetwork: "${key}" is not a route: write "GET /path" or "GET https://host/path", then "?name&name" for the parameters it carries, with no values`);
  }
  const want = target.split("/");
  return {
    target,
    names: named(names?.split("&") ?? []),
    matches: (asked) => {
      const got = asked.split("/");
      return got.length === want.length && want.every((part, i) => (part.startsWith(":") ? got[i] !== "" : part === got[i]));
    },
  };
}

function parsedBody(body: unknown): unknown {
  if (typeof body !== "string") return body ?? undefined;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

let installed = false;
/** The real fetch, from the first table in the file to the end of it. */
let real: typeof fetch | null = null;
/** What no route answered, until a test or the file has failed for it. */
const refused: string[] = [];

function refuse(said: string): never {
  refused.push(said);
  const why = `fakeNetwork: unexpected ${said}`;
  // Said now as well: a test that has already failed does not report its hooks' errors.
  process.stderr.write(`${why}\n`);
  throw new Error(why);
}

/** Put in when the first table is. On exit, not in after(): the file's own teardown
 *  still unmounts and stops services, and a request sent from there, or by a timer a
 *  test left running, must not reach a real network either. */
function untilExit(): void {
  if (real) return;
  const before = (real = globalThis.fetch);
  process.once("exit", () => {
    globalThis.fetch = before;
    if (refused.length > 0) process.exitCode = 1;
  });
}

/**
 * Replace fetch with `routes`, keyed by method, path and the names of the parameters
 * (`"GET /api/state"`, `"GET /api/plans?serviceTypeId"`). A path written out beats a pattern.
 *
 * Without `t` it stands for the whole file: call it once, at the top. With `t`, a
 * test's context or a beforeEach hook's, it is that test's alone: the next test puts in
 * its own, or has every request refused. Either way the real fetch is back only when the file is done.
 */
export function fakeNetwork(routes: Record<string, Route>, t?: TestContext | SuiteContext): FakeNetwork {
  if (installed) throw new Error("fakeNetwork is already installed: one table for a file, or one for a test, not both");
  const table = Object.entries({ ...PLUMBING, ...routes }).map(([key, answer]) => ({ key, answer, ...parsedKey(key) }));
  const twice = table.find((r, i) => table.some((other, j) => j < i && other.target === r.target && other.names === r.names));
  if (twice) throw new Error(`fakeNetwork: "${twice.key}" is in the table twice, its parameters in another order`);

  const requests: FakeRequest[] = [];

  /** The test this table belongs to has ended: its routes answer nobody else. */
  let over = false;

  /** Record the request and find its route, or refuse it. */
  const receive = (input: unknown, init?: RequestInit): { req: FakeRequest; answer: Route } => {
    if (typeof input !== "string" && !(input instanceof URL)) return refuse(`${input instanceof Request ? `Request for ${input.url}` : typeof input}: the app hands fetch a string or a URL`);
    const url = String(input);
    let method = init?.method ?? "GET";
    let parsed: URL, headers: Headers;
    try {
      // In capitals only where fetch puts it so.
      method = new Request("http://stub.invalid", { method, body: init?.body ?? null }).method;
      parsed = new URL(url, "http://stub.invalid");
      headers = new Headers(init?.headers);
    } catch (e) {
      return refuse(`${method} ${url}, which fetch cannot send: ${(e as Error).message}`);
    }
    const target = `${method} ${parsed.origin === "http://stub.invalid" ? "" : parsed.origin}${parsed.pathname}`;
    const open = over ? table.filter((r) => r.key in PLUMBING) : table;
    const names = named(parsed.searchParams.keys());
    const written = open.filter((r) => r.target === target);
    const here = written.length > 0 ? written : open.filter((r) => r.matches(target));
    const wrong = !/^(\/|https?:\/\/)/.test(url)
      ? ', which has no leading "/"'
      : /^\[object (Object|Array)\]$/.test(Object.prototype.toString.call(init?.body))
        ? ", whose body is an object and not JSON"
        : method !== method.toUpperCase()
          ? ", a method fetch leaves in lower case"
          : here.length > 0 && !here.some((r) => r.names === names)
            ? `, whose parameters are not those of ${here.map((r) => `"${r.key}"`).join(" or ")}`
            : "";
    const route = wrong ? undefined : here.find((r) => r.names === names);
    const req: FakeRequest = {
      method,
      url,
      path: parsed.pathname,
      query: parsed.searchParams,
      body: parsedBody(init?.body),
      headers,
      signal: init?.signal ?? undefined,
      init,
      route: route?.key ?? null,
    };
    requests.push(req);
    if (!route) return refuse(`${method} ${url}${wrong}`);
    return { req, answer: route.answer };
  };

  // Not an async function: a held answer lands in the turn the test lets it go, as it
  // does from a stub that awaits it, and an aborted one rejects as a real fetch does.
  untilExit();
  const standIn = (input: unknown, init?: RequestInit) =>
    new Promise<unknown>((resolve, reject) => {
      const { req, answer } = receive(input, init);
      const { signal } = req;
      if (signal?.aborted) return reject(signal.reason);
      const settle = (out: unknown): void => resolve(isResponse(out) ? out : ok(out));
      const out: unknown = typeof answer === "function" ? (answer as (req: FakeRequest) => unknown)(req) : answer;
      if (!(out instanceof Promise)) return settle(out);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      out.then(settle, reject);
    });
  globalThis.fetch = standIn as unknown as typeof fetch;
  installed = true;

  const failOnRefused = (): void => {
    if (refused.length === 0) return;
    const said = refused.splice(0).map((r) => `  ${r}`);
    throw new Error(`the test made ${said.length} request(s) no route answers:\n${said.join("\n")}\n(or an earlier test left something running that did)\nThe routes it declares:\n${table.map((r) => `  ${r.key}`).join("\n")}`);
  };
  if (t) {
    (t as TestContext).after(() => {
      installed = false;
      over = true;
      failOnRefused();
    });
  } else {
    afterEach(failOnRefused);
  }

  return {
    requests,
    sent(route) {
      if (!table.some((r) => r.key === route)) throw new Error(`fakeNetwork: "${route}" is not one of this test's routes`);
      return requests.filter((req) => req.route === route);
    },
    get logs() {
      return requests.filter((req) => req.method === "POST" && req.path === "/api/log/client").map((req) => req.body as ClientLogLine);
    },
  };
}
