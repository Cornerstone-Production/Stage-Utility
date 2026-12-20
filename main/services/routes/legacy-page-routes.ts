// Runs in EARLY_ROUTE_MODULES because the static arm serves the SPA shell before later handlers see page paths.

import { legacyPageRedirect } from "./operator-paths.js";
import type { RouteCtx } from "./context.js";

/** Use `no-store` because a cached 301 would outlive a build that drops /servicecue. */
export function movedPageHeaders(location: string): Record<string, string> {
  return { Location: location, "Cache-Control": "no-store" };
}

export async function legacyPageRoutes({ res, pathname, url, method }: RouteCtx): Promise<void> {
  if (method !== "GET" && method !== "HEAD") return;
  const target = legacyPageRedirect(pathname, url.search);
  if (target === null) return;
  res.writeHead(301, movedPageHeaders(target));
  res.end();
}
