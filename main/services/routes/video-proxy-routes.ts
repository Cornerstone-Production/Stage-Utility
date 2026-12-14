// video-proxy-routes.ts — WHEP, WHIP and HLS forwarded to the relay's loopback-only
// listeners, on Stage Utility's own origin. In EARLY_ROUTE_MODULES: these paths have no
// /api/ prefix, so the SPA fallback would swallow them otherwise.

import * as http from "node:http";

import { errorMessage } from "../errors.js";
import { scrub, scrubCause } from "../scrub.js";
import { PULL_START_TIMEOUT_MS } from "../video/reconcile-plan.js";
import { videoService } from "../video/video-service.js";
import { type RouteCtx, error, readRawBody } from "./context.js";

/** Mutable so a test can shrink them; production never assigns. */
export const proxyTimeouts = {
  /** Past PULL_START_TIMEOUT_MS, so the relay's own "source timed out" (naming the
   *  device) arrives first. */
  whepWhip: PULL_START_TIMEOUT_MS + 5_000,
  /** LL-HLS blocking reload holds the request. */
  hls: 30_000,
};
/** An SDP offer or answer is a few KB. */
const MAX_PROXY_BODY_BYTES = 64 * 1024;

/** UUIDs; a `/` would smuggle a second upstream path segment. */
const SESSION_PATTERN = /^[A-Za-z0-9-]+$/;
/** The three extensions MediaMTX's HLS server answers. No `/` in the class, so a percent-encoded traversal
 *  attempt (`..%2Fsecret.m3u8`) fails this outright: the `%` is not in it. */
const HLS_FILE_PATTERN = /^[A-Za-z0-9_.-]+\.(m3u8|mp4|m4s)$/;

const PREFIX = "/video/";

type Parsed =
  | { feedId: string; kind: "whep" | "whip"; session: string | null }
  | { feedId: string; kind: "hls"; file: string };

/**
 * Split `/video/<feedId>/<rest>`. "unclaimed" falls through to the next module;
 * "invalid" is ours but garbage, a 404 rather than the SPA shell. `..` is already
 * collapsed by `new URL`; a `%`-encoded traversal is refused by the patterns.
 */
function parseRequest(pathname: string): Parsed | "unclaimed" | "invalid" {
  if (!pathname.startsWith(PREFIX)) return "unclaimed";
  const rest = pathname.slice(PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return "unclaimed"; // no feed id, or no sub-path at all
  const feedId = rest.slice(0, slash);
  const tail = rest.slice(slash + 1);
  if (tail === "") return "unclaimed";

  for (const kind of ["whep", "whip"] as const) {
    if (tail === kind) return { feedId, kind, session: null };
    if (tail.startsWith(`${kind}/`)) {
      const session = tail.slice(kind.length + 1);
      return SESSION_PATTERN.test(session) ? { feedId, kind, session } : "invalid";
    }
  }
  return HLS_FILE_PATTERN.test(tail) ? { feedId, kind: "hls", file: tail } : "invalid";
}

function upstreamPath(target: { path: string }, parsed: Parsed, search: string): string {
  if (parsed.kind === "hls") return `${target.path}/${parsed.file}${search}`;
  return parsed.session ? `${target.path}/${parsed.session}` : target.path;
}

/**
 * A relay Location is relative to the relay's root (WHEP/WHIP creation, and HLS's
 * cookie-check 302) and must read back on this origin. whep/whip are checked in full,
 * session included; HLS by the feed prefix only.
 */
function rewriteLocation(location: string, feedId: string, kind: "whep" | "whip" | "hls"): string | null {
  const prefix = `/${feedId}/`;
  if (!location.startsWith(prefix)) return null;
  if (kind === "hls") return `/video/${location.slice(1)}`;
  const rest = location.slice(prefix.length);
  const kindPrefix = `${kind}/`;
  if (!rest.startsWith(kindPrefix)) return null;
  const session = rest.slice(kindPrefix.length);
  return SESSION_PATTERN.test(session) ? `/video/${location.slice(1)}` : null;
}

function reportProxyFailure(feedId: string, err: unknown): void {
  const message = errorMessage(err);
  const decision = videoService.proxyOutage.fail(feedId, message, Date.now());
  if (decision.log) {
    console.warn(`[video] proxy to relay failed for ${scrub(feedId)}: ${scrubCause(message)}${scrub(decision.note)}`);
  }
}

function reportProxyRecovered(feedId: string): void {
  const decision = videoService.proxyOutage.ok(feedId, Date.now());
  if (decision.log) {
    console.log(`[video] proxy to the relay for ${scrub(feedId)} is answering again${scrub(decision.note)}`);
  }
}

/** Only Content-Type, OBS's WHIP Authorization, and the relay's own HLS cookie. */
function forwardedHeaders(req: http.IncomingMessage, bodyLength: number | null): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  const contentType = req.headers["content-type"];
  if (contentType) headers["content-type"] = contentType;
  const authorization = req.headers["authorization"];
  if (authorization) headers["authorization"] = authorization;
  const cookie = req.headers.cookie;
  if (cookie) headers.cookie = cookie;
  if (bodyLength !== null) headers["content-length"] = String(bodyLength);
  return headers;
}

/**
 * Forward one request and pipe the answer straight back. `clientGone` keeps a viewer
 * leaving out of the relay's outage log.
 */
function forwardToUpstream(
  c: RouteCtx,
  target: { host: "127.0.0.1"; port: number; owner: string },
  path: string,
  timeoutMs: number,
  body: Buffer | null,
  feedId: string,
  kind: "whep" | "whip" | "hls",
): Promise<void> {
  // A `-listen` path's failures fold into its feed's own log run, which removeFeed() drops.
  const outageId = target.owner;
  return new Promise((resolve) => {
    const { req, res, method } = c;
    let clientGone = false;
    const upstreamReq = http.request(
      {
        host: target.host,
        port: target.port,
        path,
        method,
        headers: forwardedHeaders(req, body ? body.length : null),
        timeout: timeoutMs,
      },
      (upstreamRes) => {
        reportProxyRecovered(outageId);
        const outHeaders: http.OutgoingHttpHeaders = {};
        for (const h of ["content-type", "content-length", "etag", "set-cookie"]) {
          const v = upstreamRes.headers[h];
          if (v !== undefined) outHeaders[h] = v;
        }
        const location = upstreamRes.headers.location;
        const rewritten = typeof location === "string" ? rewriteLocation(location, feedId, kind) : null;
        // A redirect whose target is not this feed's own would reach the browser with no
        // Location, a redirect to nowhere: refused, and said on the outage log.
        const status = upstreamRes.statusCode ?? 502;
        if (status >= 300 && status < 400 && location !== undefined && !rewritten) {
          upstreamRes.resume();
          reportProxyFailure(outageId, new Error(`the relay answered ${status} to an address this proxy does not forward`));
          error(res, "The video relay answered with a redirect this server does not forward", 502);
          resolve();
          return;
        }
        if (rewritten) outHeaders.location = rewritten;
        // LL-HLS reuses file names across a stream: never cached.
        if (kind === "hls") outHeaders["cache-control"] = "no-store";
        res.writeHead(status, outHeaders);
        upstreamRes.pipe(res);
        upstreamRes.on("error", (err) => {
          // A relay dying mid-segment is news; the viewer's own departure is not.
          if (!clientGone) reportProxyFailure(outageId, err);
          res.destroy();
          resolve();
        });
        res.on("finish", resolve);
        res.on("close", resolve);
      },
    );
    upstreamReq.on("timeout", () => {
      upstreamReq.destroy(new Error("The video relay did not answer in time"));
    });
    upstreamReq.on("error", (err) => {
      // The viewer left first (the close handler destroyed this request): nothing to report or answer.
      if (clientGone) {
        resolve();
        return;
      }
      reportProxyFailure(outageId, err);
      if (res.headersSent || res.writableEnded || res.destroyed) res.destroy();
      else error(res, errorMessage(err), 502);
      resolve();
    });
    // A viewer gone mid-stream must not leave the upstream half running.
    res.on("close", () => {
      clientGone = true;
      upstreamReq.destroy();
    });
    if (body) upstreamReq.end(body);
    else upstreamReq.end();
  });
}

export async function videoProxyRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, url, method } = c;
  const parsed = parseRequest(pathname);
  if (parsed === "unclaimed") return;
  if (parsed === "invalid") {
    error(res, "Not found", 404);
    return;
  }

  const target = videoService.relayTarget(parsed.feedId, parsed.kind);
  if ("refuse" in target) {
    error(res, target.refuse === 503 ? target.error : "Not found", target.refuse);
    return;
  }

  // HLS is read-only: any other method is refused before the body is read.
  if (parsed.kind === "hls" && method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "application/json", Allow: "GET, HEAD" });
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  // Buffered, so an over-cap body never reaches the relay.
  const body = parsed.kind === "hls" ? null : Buffer.from(await readRawBody(req, MAX_PROXY_BODY_BYTES));

  // Only a new WHEP session or a playlist GET says someone wants to watch.
  const isWhepCreate = parsed.kind === "whep" && parsed.session === null && method === "POST";
  const isPlaylistGet = parsed.kind === "hls" && parsed.file.endsWith(".m3u8") && method === "GET";
  if (isWhepCreate || isPlaylistGet) videoService.markRequested(target.owner);

  const path = upstreamPath(target, parsed, url.search);
  const timeoutMs = parsed.kind === "hls" ? proxyTimeouts.hls : proxyTimeouts.whepWhip;
  await forwardToUpstream(c, target, path, timeoutMs, body, parsed.feedId, parsed.kind);
}
