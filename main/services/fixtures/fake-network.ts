// fake-network.ts — the one stand-in for fetch in a test.
//
// The routes, and what each one answers, are written in the test. This owns what
// never varies: matching a request to its route, recording it, refusing one no route
// answers, and putting the real fetch back.
//
//   const net = fakeNetwork({
//     "GET /api/patch": () => FILE,
//     "POST /api/boards": (req) => reply(409, { error: `no ${(req.body as Board).name}` }),
//     "GET /api/state": () => { throw new TypeError("fetch failed"); },
//   });
//   …
//   assert.equal(net.sent("GET /api/patch").length, 1);
//
// EVERY REQUEST IS RECORDED, in full and in order: the page's log lines, its channel
// reports and the refused ones too. A test reads the part it needs.
//
// AN UNEXPECTED REQUEST FAILS THE TEST. Rejecting is not enough: the app catches a
// failed read and draws on, so the test passes. The request is remembered too, and
// the test it was sent in fails when it ends. A test about a route that is missing
// or down declares it, as a route that throws.
//
// No DOM and no Testing Library here (its `screen` binds to `document` when first
// imported): main, renderer and scripts tests all import this.

import { afterEach, type SuiteContext, type TestContext } from "node:test";

/** One POST to /api/log/client, as logToServer sent it. */
export interface ClientLogLine {
  tag: string;
  message: string;
}

/** A response in the shape apiFetch reads, with `status` and a JSON body. */
export function reply(status: number, json: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? "OK" : "Error",
    json: async () => json,
    text: async () => JSON.stringify(json),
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

/** `METHOD /path`, or `METHOD https://host/path` for a request to another host, where
 *  a `:name` segment is any one segment. */
function matcher(key: string): (target: string) => boolean {
  if (!/^[A-Z]+ (https?:\/\/[^/?#\s]+)?\/[^?#\s]*$/.test(key)) {
    throw new Error(`fakeNetwork: "${key}" is not a route: write "GET /path" or "GET https://host/path", with no query`);
  }
  const want = key.split("/");
  return (target) => {
    const got = target.split("/");
    return got.length === want.length && want.every((part, i) => (part.startsWith(":") ? got[i] !== "" : part === got[i]));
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

/**
 * Replace fetch with `routes`, keyed by method and path (`"GET /api/state"`). The
 * query is not matched on; the function gets it. A key written out beats a pattern.
 *
 * Without `t` it stands for the whole file: call it once, at the top. With `t`, a
 * test's context or a beforeEach hook's, it stands until that test ends.
 */
export function fakeNetwork(routes: Record<string, Route>, t?: TestContext | SuiteContext): FakeNetwork {
  if (installed) throw new Error("fakeNetwork is already installed: one table for a file, or one for a test, not both");
  const table = Object.entries({ ...PLUMBING, ...routes }).map(([key, answer]) => ({ key, answer, matches: matcher(key) }));

  const requests: FakeRequest[] = [];
  const refused: string[] = [];

  /** Record the request and find its route, or refuse it. */
  const receive = (input: unknown, init?: RequestInit): { req: FakeRequest; answer: Route } => {
    if (typeof input !== "string" && !(input instanceof URL)) throw new Error("fakeNetwork takes a URL or a string, which is all the app hands to fetch");
    const url = String(input);
    const parsed = new URL(url, "http://stub.invalid");
    const method = (init?.method ?? "GET").toUpperCase();
    const target = `${method} ${parsed.origin === "http://stub.invalid" ? "" : parsed.origin}${parsed.pathname}`;
    const route = table.find((r) => r.key === target) ?? table.find((r) => r.matches(target));
    const req: FakeRequest = {
      method,
      url,
      path: parsed.pathname,
      query: parsed.searchParams,
      body: parsedBody(init?.body),
      headers: new Headers(init?.headers),
      signal: init?.signal ?? undefined,
      init,
      route: route?.key ?? null,
    };
    requests.push(req);
    if (!route) {
      const said = `${method} ${url}`;
      refused.push(said);
      const why = `fakeNetwork: unexpected ${said}`;
      // Said now as well: a test that has already failed does not report its hooks' errors.
      process.stderr.write(`${why}\n`);
      throw new Error(why);
    }
    return { req, answer: route.answer };
  };

  // Not an async function: a held answer lands in the turn the test lets it go, as it
  // does from a stub that awaits it, and an aborted one rejects as a real fetch does.
  const real = globalThis.fetch;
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
    throw new Error(`the test made ${said.length} request(s) no route answers:\n${said.join("\n")}\nThe routes it declares:\n${table.map((r) => `  ${r.key}`).join("\n")}`);
  };
  const restore = (): void => {
    globalThis.fetch = real;
    installed = false;
  };
  if (t) {
    (t as TestContext).after(() => {
      restore();
      failOnRefused();
    });
  } else {
    afterEach(failOnRefused);
    // On exit, not in after(): the file's own teardown still unmounts and stops services,
    // and a request sent from there must not reach a real network either.
    process.once("exit", () => {
      restore();
      if (refused.length > 0) process.exitCode = 1;
    });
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
