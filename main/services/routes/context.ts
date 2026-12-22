// context.ts — the shared surface every route module is written against.
//
// remote-server.ts owns the listener and the dispatch, event-stream.ts the SSE hub and
// static-files.ts the static-file path; each
// domain's routes live in a sibling module here and are handed this context. The
// helpers below moved out of remote-server.ts unchanged so nothing imports the
// server back (route modules stay a leaf of the dependency graph).

import { formatBytes } from "../bytes-format.js";
import * as http from "http";
import * as zlib from "node:zlib";

import { errorMessage } from "../errors.js";
import { Refused } from "../refused.js";
import { logShortened, replyMessage, replyStatus, replyText } from "../reply-error.js";
import { isRecord } from "../../types/is-record.js";
import { typeName } from "../restore-check.js";
import { isCrossOrigin } from "../http-origin.js";
import { scrub, scrubCause } from "../scrub.js";

/** Everything a route handler needs about the request in flight. */
export interface RouteCtx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  /** Path only — query lives on `url`. */
  pathname: string;
  url: URL;
  /** Upper-case HTTP method, defaulted to GET by the caller. */
  method: string;
}

/**
 * A domain's route table.
 *
 * A handler returns once it has responded; the dispatcher uses `res.headersSent`
 * to decide whether the request is finished, so a module that matches nothing
 * simply falls through to the next one. That is the same contract the routes had
 * as one long if-chain — a bare `return` still means "handled, stop".
 *
 * ⚠️ THE ONE RULE: a route MUST finish responding before it returns. `await` the
 * upstream call; never fire a callback-style request and return, expecting the
 * callback to reply later.
 *
 * Why it matters: on return the dispatcher checks `res.headersSent`. A route that
 * has not replied yet looks unhandled, so the dispatcher continues, the 404 arm
 * ends the response, and the late `res.writeHead()` throws ERR_HTTP_HEADERS_SENT
 * from an event callback — which is unhandled and TAKES THE PROCESS DOWN, blanking
 * every display. The ProPresenter thumbnail proxy did exactly this; it now awaits
 * (see fetchThumbnail in proxy-routes.ts).
 */
export type RouteModule = (c: RouteCtx) => Promise<void>;

/** Below this a JSON body goes out as it is: the compressed form plus its header
 *  saves nothing worth the work. */
export const GZIP_MIN_BYTES = 8 * 1024;

export function json(res: http.ServerResponse, data: unknown, status = 200): void {
  // Log and ignore a second reply because the client already received the first.
  if (res.headersSent || res.writableEnded) {
    console.warn(
      "[routes] ignored a second reply — the response was already sent; status:",
      scrub(status),
    );
    return;
  }
  const body = JSON.stringify(data);
  // Use gzip only when accepted and worth it. Test stand-ins may lack `res.req`.
  const accepts = /\bgzip\b/.test(String(res.req?.headers["accept-encoding"] ?? ""));
  if (accepts && body.length >= GZIP_MIN_BYTES) {
    res.writeHead(status, { "Content-Type": "application/json", "Content-Encoding": "gzip", Vary: "Accept-Encoding" });
    res.end(zlib.gzipSync(body, { level: 4 }));
    return;
  }
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body);
}

/** A boolean query parameter: `1`/`0` (or `true`/`false`) with a default when
 *  absent, and null for anything else. A query the caller got wrong is a 400, not
 *  a silent fallback to a section they did not ask for. */
export function queryFlag(url: URL, name: string, fallback: boolean): boolean | null {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return null;
}

/** A numeric query parameter, or null when it is absent, empty, only
 *  whitespace, or not a finite number. `Number("")` is 0, so a bare `?since=`
 *  read with Number alone is a position rather than "not given"; every route
 *  reads a number through this so that means the same thing everywhere. The
 *  caller applies its own range, rounding and default. */
export function queryNumber(url: URL, name: string): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * `message` as a reply may say it: no file path, no stack frame (reply-error.ts).
 * The full text goes to the log when anything was taken out, so a route that
 * answers with a caught error's message and logs nothing of its own still leaves
 * the cause where an operator can read it.
 */
export function replyShown(message: string): string {
  const shown = replyText(message);
  logShortened(message, shown);
  return shown;
}

export function error(res: http.ServerResponse, message: string, status = 400, code?: string): void {
  const shown = replyShown(message);
  json(res, code ? { error: shown, code } : { error: shown }, status);
}

/**
 * Answer a caught error: its message as a reply may say it (replyMessage), at the
 * status it deserves. `fallback` is what the route refusing a body answers (400);
 * a failed write is a 500 and an unreadable store a 503 whatever `fallback` is
 * (replyStatus, the dispatcher's rule), so a disk failure never reads as the caller's
 * own bad request.
 */
export function replyFailure(res: http.ServerResponse, err: unknown, fallback = 400): void {
  error(res, replyMessage(err), replyStatus(err, fallback));
}

type FieldKind = "boolean" | "number" | "string" | "number|null" | "string|null";
type FieldValue<K extends FieldKind> = K extends "boolean" ? boolean : K extends "number" ? number : K extends "string" ? string : K extends "string|null" ? string | null : number | null;

/**
 * The fields `spec` names that `body` carries, each of its kind: a partial update's
 * body. Null, having answered 400 naming the field, when one is present with the wrong
 * kind; dropping it and answering 200 told the caller a change was saved that was not.
 */
export function typedFields<const S extends Record<string, FieldKind>>(
  res: http.ServerResponse,
  body: Record<string, unknown>,
  spec: S,
): { [K in keyof S]?: FieldValue<S[K]> } | null {
  const out = new Map<string, unknown>();
  for (const [key, kind] of Object.entries(spec)) {
    const v = body[key];
    if (v === undefined || !Object.hasOwn(body, key)) continue;
    const nullable = kind === "number|null" || kind === "string|null";
    const base = kind === "number|null" ? "number" : kind === "string|null" ? "string" : kind;
    const ok = (nullable && v === null) || (base === "number" ? typeof v === "number" && Number.isFinite(v) : typeof v === base);
    if (!ok) {
      error(res, `body.${key} must be ${nullable ? `${typeName(base)} or null` : typeName(base)}`);
      return null;
    }
    out.set(key, v);
  }
  return Object.fromEntries(out) as { [K in keyof S]?: FieldValue<S[K]> };
}

/** `body[key]` when it is a `kind`, else a Refused: "body.<key> (<kind>) required". */
export function requiredField<const K extends "string" | "boolean">(body: Record<string, unknown>, key: string, kind: K): FieldValue<K> {
  const v = body[key];
  if (typeof v !== kind) throw new Refused(`body.${key} (${kind}) required`);
  return v as FieldValue<K>;
}

/**
 * Refuse a browser request that comes from another site: a 403 and a
 * `[remote-server] rejected cross-origin` line, the same line the mutating-method
 * gate in remote-server.ts writes for the same refusal. True when it refused, so
 * the route returns. For a read that answers a live secret, which the gate leaves
 * open by design for LAN peers.
 */
export function refuseCrossOrigin(c: Pick<RouteCtx, "req" | "res" | "method" | "pathname">): boolean {
  if (!isCrossOrigin(c.req.headers.origin, c.req.headers.host)) return false;
  console.warn(`[remote-server] rejected cross-origin ${scrub(c.method)} ${scrub(c.pathname)} from ${scrub(c.req.headers.origin)}`);
  error(c.res, "cross-origin request rejected", 403);
  return true;
}

/**
 * A Planning Center read that failed: 502 with PCO's own reason, and a [pco]
 * line naming which read.
 *
 * The line is the point. pco-http logs a retry, never the read that finally
 * failed, so an outage used to leave a screen saying "Couldn't load the plan"
 * and a log with nothing in it. 502 rather than 500 because the request was
 * well-formed and the upstream is what is down — see pco-outage-status.test.ts.
 */
export function pcoReadFailed(res: http.ServerResponse, what: string, err: unknown): void {
  const message = errorMessage(err);
  // The caller named something that is not a Planning Center id, or Planning Center is
  // not set up: the caller's mistake or the operator's setup, not an outage, and PCO was
  // never asked. 400, and the message says which.
  if (err instanceof Refused) {
    console.warn(`[pco] ${scrub(what)} read refused: ${scrubCause(message)}`);
    error(res, message, err.status);
    return;
  }
  console.warn(`[pco] ${scrub(what)} read failed: ${scrubCause(message)}`);
  error(res, message, 502);
}

/** Every body needs a ceiling because the server has no auth and curl sends no Origin. */
export const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;
/** Held in memory (readRawBody: one buffer, about one and a half times the body at its peak), so sized for a Pi. Larger uploads need streaming. */
export const MAX_UPLOAD_BODY_BYTES = 128 * 1024 * 1024;

/** Raised per route to fit what the image store accepts (bodyLimits.test.ts). */
export const MAX_IMAGE_BODY_BYTES = 24 * 1024 * 1024;
/** A snapshot embeds every config file and uploaded image. */
export const MAX_CONFIG_BODY_BYTES = 64 * 1024 * 1024;

/** Thrown past the route handlers so remote-server can answer 413. */
export class BodyTooLargeError extends Error {
  readonly status = 413;
  constructor(limit: number) {
    super(`Request body exceeds ${formatBytes(limit, { whole: true })}`);
    this.name = "BodyTooLargeError";
  }
}

/** The size the sender declares, refused early when it is over the limit; null
 *  for a chunked request, which declares none. */
function declaredSize(req: http.IncomingMessage, limit: number): number | null {
  const header = req.headers["content-length"];
  if (header === undefined) return null;
  const declared = Number(header);
  if (!Number.isSafeInteger(declared) || declared < 0) return null;
  if (declared > limit) throw new BodyTooLargeError(limit);
  return declared;
}

/** A declared body up to this size is reserved before its bytes arrive. */
const RESERVED_UP_FRONT = 64 * 1024;

/**
 * The request body as bytes, held once. `readBody` parses JSON and would mangle a
 * binary upload, so anything carrying a file uses this instead.
 *
 * A declared size is the sender's claim. Reserved as soon as the headers arrived,
 * it let a connection that sent nothing more hold a buffer of the route's cap for
 * as long as it stayed open, one per connection. So a small declared body is
 * reserved up front, and a larger one once half of it has arrived: what is
 * reserved stays within twice what was received, and each byte is still copied
 * once into the one buffer returned. A chunked request, which declares no size,
 * keeps its chunks and joins them once at the end.
 */
export async function readRawBody(
  req: http.IncomingMessage,
  limit = MAX_UPLOAD_BODY_BYTES,
): Promise<Buffer> {
  const declared = declaredSize(req, limit);
  let into = declared !== null && declared <= RESERVED_UP_FRONT ? Buffer.allocUnsafe(declared) : null;
  // No more than the route allows, and no more than the sender declared: past its
  // own header the body would run off the end of the buffer reserved for it.
  const bound = Math.min(declared ?? limit, limit);
  let chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = chunk as Buffer;
    // Checked as it arrives, not just against the header: content-length is the
    // sender's claim and a chunked request does not send one at all.
    if (total + bytes.byteLength > bound) {
      // Pause, do NOT destroy. Destroying the request tears down the socket, and
      // the 413 written afterwards is silently dropped — the caller saw
      // ECONNRESET on exactly the path this streaming check exists for.
      req.pause();
      throw new BodyTooLargeError(limit);
    }
    if (!into && declared !== null && (total + bytes.byteLength) * 2 >= declared) {
      into = Buffer.allocUnsafe(declared);
      let at = 0;
      for (const held of chunks) at += held.copy(into, at);
      chunks = [];
    }
    if (into) bytes.copy(into, total);
    else chunks.push(bytes);
    total += bytes.byteLength;
  }
  return into ? into.subarray(0, total) : Buffer.concat(chunks, total);
}

/** A body that is not JSON. Declares 400, which handlerErrorStatus passes through,
 *  so a route that reads its body with a bare `await readBody(req)` answers 400
 *  rather than the 500 a status-less Error becomes. */
export class BadJsonBodyError extends Error {
  readonly status = 400;
  constructor(message = "Invalid JSON body") {
    super(message);
    this.name = "BadJsonBodyError";
  }
}

/** The request body parsed as JSON; `{}` for an empty body. Throws
 *  BodyTooLargeError (413) over `limit` and BadJsonBodyError (400) for text that
 *  is not JSON. Any JSON value comes back as it is — a route that needs an
 *  object uses readJsonObject. */
export async function readBody(
  req: http.IncomingMessage,
  limit = MAX_JSON_BODY_BYTES,
): Promise<unknown> {
  // Decode the whole body because per-chunk decoding can split multi-byte characters.
  const text = (await readRawBody(req, limit)).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new BadJsonBodyError();
  }
}

/**
 * A JSON body that must be an object. Throws BadJsonBodyError (400) for text that
 * is not JSON and for JSON that is not an object (an array, a string, `null`),
 * BodyTooLargeError (413) over `limit`. A route with no handling of its own
 * writes `const body = await readJsonObject(req)` and the dispatcher answers.
 */
export async function readJsonObject(
  req: http.IncomingMessage,
  limit = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const body = await readBody(req, limit);
  if (!isRecord(body)) throw new BadJsonBodyError("the body must be a JSON object");
  return body;
}

/**
 * Invalid JSON or null reads as `{}`. Other JSON values are returned as parsed.
 * A too-large body still throws a 413.
 */
export async function readBodyTolerant(
  req: http.IncomingMessage,
  limit = MAX_JSON_BODY_BYTES,
): Promise<unknown> {
  try {
    return (await readBody(req, limit)) ?? {};
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    return {};
  }
}

/** readBodyTolerant, narrowed: a body that is not a JSON object (an array, a
 *  string, a number) reads as `{}`, so a caller can read fields off it. */
export async function readBodyOrEmpty(
  req: http.IncomingMessage,
  limit = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const body = await readBodyTolerant(req, limit);
  return isRecord(body) ? body : {};
}

/**
 * A JSON body that must be an object. Null, having answered 400 with the
 * reason, for a body that is not JSON or is JSON but not an object (an array,
 * a string, null). A body over `limit` still throws BodyTooLargeError, which
 * the server answers 413: too large to read is not the same as unreadable.
 */
export async function readObjectBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  limit = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown> | null> {
  try {
    return await readJsonObject(req, limit);
  } catch (err) {
    if (!(err instanceof BadJsonBodyError)) throw err;
    error(res, err.message);
    return null;
  }
}

/** Narrow an untrusted body value to a ViewKind. Lives with the type, so a
 *  store can use it without importing the route context. */
export { isDisplayKind } from "../../types/views.js";
