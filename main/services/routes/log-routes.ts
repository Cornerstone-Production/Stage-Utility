// log-routes.ts — the /log viewer, its /logs alias, and the JSON behind them.
// This runs before ROUTE_MODULES so /log can answer before the SPA fallback.

import { appTimeZone, isFollowingHostTimeZone } from "../app-timezone.js";
import { getLevelCounts, getLogSince } from "../log-buffer.js";
import { buildLogChecks } from "../log-checks.js";
import { integrationManager } from "../integration-manager.js";
import { renderLogPage } from "../log-page.js";
import { pcoHttp } from "../pco-http.js";
import { secretsMatch } from "../secret-compare.js";
import { SERVER_VERSION } from "../server-version.js";
import { type RouteCtx, error, json, queryNumber } from "./context.js";
import { CANONICAL_LOG_PATH, LOG_PAGE_PATHS } from "./log-paths.js";

/** Read the token per request so tests can set it. */
export function logAuthed(url: URL): boolean {
  const token = process.env.STAGE_UTILITY_LOG_TOKEN || null;
  return !token || secretsMatch(url.searchParams.get("token") ?? "", token);
}

export async function logRoutes(c: RouteCtx): Promise<void> {
  const { res, pathname, method, url } = c;
  if (method !== "GET") return;

  if ((LOG_PAGE_PATHS as readonly string[]).includes(pathname)) {
    // Check the token before redirecting /logs.
    if (!logAuthed(url)) {
      res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Unauthorized — append ?token=…");
      return;
    }
    if (pathname !== CANONICAL_LOG_PATH) {
      // Use 302 because the server cannot clear a cached 301 from an operator’s browser.
      res.writeHead(302, { Location: CANONICAL_LOG_PATH + url.search, "Cache-Control": "no-store" });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
    res.end(renderLogPage(appTimeZone()));
    return;
  }

  if (pathname === "/api/log") {
    if (!logAuthed(url)) {
      error(res, "unauthorized", 401);
      return;
    }
    // No usable `?since=` is null: "give me everything".
    const slice = getLogSince(queryNumber(url, "since"));
    json(res, {
      ...slice,
      checks: buildLogChecks({
        version: SERVER_VERSION,
        uptimeSec: process.uptime(),
        timeZone: appTimeZone(),
        followingHost: isFollowingHostTimeZone(),
        ...getLevelCounts(),
        states: integrationManager.getStates(),
        descriptors: integrationManager.getDescriptors(),
        pcoRate: pcoHttp.rateLimitStatus(),
      }),
    });
    return;
  }
}
