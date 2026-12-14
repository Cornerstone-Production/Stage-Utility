// context.ts — the shared surface every route module is written against.
//
// remote-server.ts owns the listener, the SSE hub and the static-file path; each
// domain's routes live in a sibling module here and are handed this context. The
// helpers below moved out of remote-server.ts unchanged so nothing imports the
// server back (route modules stay a leaf of the dependency graph).

import { formatBytes } from "../bytes-format.js";
import * as http from "http";
import * as zlib from "node:zlib";

import { errorMessage } from "../errors.js";
import { logShortened, replyMessage, replyStatus, replyText } from "../reply-error.js";
import { isRecord } from "../../types/is-record.js";
import { PcoNotConfigured, PcoUrlRefused } from "../pco-path.js";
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
  // A second reply is a BUG, but it must not be a fatal one.
  //
  // The rule above says a route replies exactly once. When one does not -- an
  // await after the response, a handler whose catch fires late -- writeHead on a
  // finished response throws ERR_HTTP_HEADERS_SENT, and thrown from inside an
  // async handler's catch that is an unhandled rejection, which takes the process
  // down and blanks every display. A view import whose post-response
  // reloadViews() rejected did exactly that.
  //
  // Losing the second reply is the right trade: the first one already reached the
  // client. It is logged rather than swallowed, because a route replying twice is
  // something to go and fix.
  if (res.headersSent || res.writableEnded) {
    // Scrubbed: this file is request-facing, and log-injection.test.ts holds
    // every interpolation AND every argument in it to scrub(). `status` is our
    // own number, but the rule exists so nobody has to judge that case by case —
    // moving a value out of the template and into an argument used to step
    // around the interpolation half of it, which is why there is an argument
    // half.
    console.warn(
      "[routes] ignored a second reply — the response was already sent; status:",
      scrub(status),
    );
    return;
  }
  const body = JSON.stringify(data);
  // Compressed when the browser says it accepts gzip and the body is big enough
  // to matter. A month of History is about 1 MB of repetitive numbers; level 4
  // takes JSON like it to about an eighth for roughly 3 ms per MB here, and a
  // phone on the building Wi-Fi was spending most of the page load downloading it.
  // `res.req` is the request Node attached; a response built without one (a
  // test's stand-in) is simply sent plain.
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

type FieldKind = "boolean" | "number" | "string" | "number|null";
type FieldValue<K extends FieldKind> = K extends "boolean" ? boolean : K extends "number" ? number : K extends "string" ? string : number | null;
const FIELD_KIND_TEXT: Record<FieldKind, string> = { boolean: "true or false", number: "a number", string: "text", "number|null": "a number or null" };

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
    const ok = kind === "number" || kind === "number|null"
      ? (typeof v === "number" && Number.isFinite(v)) || (kind === "number|null" && v === null)
      : typeof v === kind;
    if (!ok) {
      error(res, `body.${key} must be ${FIELD_KIND_TEXT[kind]}`);
      return null;
    }
    out.set(key, v);
  }
  return Object.fromEntries(out) as { [K in keyof S]?: FieldValue<S[K]> };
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
 * The line is the point. pco-service logs a retry, never the read that finally
 * failed, so an outage used to leave a screen saying "Couldn't load the plan"
 * and a log with nothing in it. 502 rather than 500 because the request was
 * well-formed and the upstream is what is down — see pco-outage-status.test.ts.
 */
export function pcoReadFailed(res: http.ServerResponse, what: string, err: unknown): void {
  const message = errorMessage(err);
  // The caller named something that is not a Planning Center id, or Planning Center is
  // not set up: the caller's mistake or the operator's setup, not an outage, and PCO was
  // never asked. 400, and the message says which.
  if (err instanceof PcoUrlRefused || err instanceof PcoNotConfigured) {
    console.warn(`[pco] ${scrub(what)} read refused: ${scrubCause(message)}`);
    error(res, message, 400);
    return;
  }
  console.warn(`[pco] ${scrub(what)} read failed: ${scrubCause(message)}`);
  error(res, message, 502);
}

/**
 * Ceilings on an incoming request body.
 *
 * Neither reader had one. The app has no auth by design — it is LAN-trusted —
 * and a POST sent by curl carries no Origin, so the cross-origin write gate does
 * not apply to it either. `curl -X POST --data-binary @big.bin` therefore
 * accumulated without bound until the heap died, taking every stage display with
 * it and losing whatever the recorders had not yet flushed. Two limits because
 * the two bodies are nothing alike: JSON here is config, an upload is a zip or an
 * image.
 */
export const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;
/**
 * Upload ceiling, sized for the hardware rather than for the format.
 *
 * readRawBody holds the chunk list, then Buffer.concat allocates a second full
 * copy — so the peak is roughly twice the body. 512 MB was above what a
 * Raspberry Pi survives, which left the unauthenticated OOM this cap exists to
 * prevent still one curl away; the number just had to be reached. 128 MB is
 * comfortably larger than any real archive this app produces and safe to hold
 * twice on the smallest supported box. A bundle genuinely bigger than this wants
 * streaming to a temp file, not a bigger number.
 */
export const MAX_UPLOAD_BODY_BYTES = 128 * 1024 * 1024;

/**
 * JSON ceilings for the two routes that legitimately carry a payload.
 *
 * The 8 MB default is the right size for config POSTs and wrong for these: the
 * app's own image limit is 12 MB, base64 adds about a third, and a config
 * snapshot embeds every stored image at once. So the app could export a backup
 * it then refused to import, and reject an image the image store would have
 * accepted — a 413 from a limit nobody had lined up against the limit beside it.
 *
 * Raised here per route rather than globally: the small default is what keeps an
 * unauthenticated LAN POST from growing without bound, and these two are the
 * only routes with a reason to be bigger. `bodyLimits.test.ts` fails if either
 * of these ever drops below what the image store accepts, which is the drift
 * that caused this.
 */
export const MAX_IMAGE_BODY_BYTES = 24 * 1024 * 1024;
/** A snapshot carries every config file AND every uploaded image, base64'd. Big
 *  enough for a real install's worth; a bundle past this wants streaming to a
 *  temp file rather than a larger number held twice in memory on a Pi. */
export const MAX_CONFIG_BODY_BYTES = 64 * 1024 * 1024;

/** Thrown past the route handlers so remote-server can answer 413. */
export class BodyTooLargeError extends Error {
  readonly status = 413;
  constructor(limit: number) {
    super(`Request body exceeds ${formatBytes(limit, { whole: true })}`);
    this.name = "BodyTooLargeError";
  }
}

/** Refuse early when the sender declares a size over the limit. */
function refuseDeclared(req: http.IncomingMessage, limit: number): void {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLargeError(limit);
}

/** The request body as bytes. `readBody` parses JSON and would mangle a binary
 *  upload, so anything carrying a file uses this instead. */
export async function readRawBody(
  req: http.IncomingMessage,
  limit = MAX_UPLOAD_BODY_BYTES,
): Promise<Uint8Array> {
  refuseDeclared(req, limit);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).byteLength;
    // Checked as it arrives, not just against the header: content-length is the
    // sender's claim and a chunked request does not send one at all.
    if (total > limit) {
      // Pause, do NOT destroy. Destroying the request tears down the socket, and
      // the 413 written afterwards is silently dropped — the caller saw
      // ECONNRESET on exactly the path this streaming check exists for.
      req.pause();
      throw new BodyTooLargeError(limit);
    }
    chunks.push(chunk as Buffer);
  }
  return new Uint8Array(Buffer.concat(chunks, total));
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
  // Decoded once, from the whole body. Decoding each chunk as it arrived split any
  // multi-byte character that straddled a chunk boundary into two halves, each of
  // which decodes to U+FFFD — so a curly apostrophe in a song title or an accent
  // in a name came back as replacement characters, depending only on where TCP
  // happened to cut the stream.
  const text = Buffer.from(await readRawBody(req, limit)).toString("utf8");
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
 * Read a JSON body, tolerating junk but NOT an oversized one. Any JSON value
 * comes back as it is, an array or a string included; a body that is not JSON,
 * or is `null`, reads as `{}`. A caller that needs to tell an array from an
 * object uses this; one that only reads fields uses readBodyOrEmpty.
 *
 * Replaces `readBody(req).catch(() => ({}))`, which was written to shrug off an
 * unparseable body and also swallowed the size limit — so an over-cap request
 * proceeded with an empty body and answered 200, and the 413 never reached
 * anyone. A body too large to read is a different thing from a body we chose not
 * to parse.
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
