// A 308 keeps the method and body, so a POST to the old path still posts.

import type { RouteCtx } from "./context.js";
import { movedPageHeaders } from "./legacy-page-routes.js";
import { movedPath } from "./operator-paths.js";

/** Old API prefix to new. */
const MOVED_API_PREFIXES: readonly (readonly [from: string, to: string])[] = [["/api/scriptview", "/api/servicecue"]];

/** Where a request for a moved API path should go, or null. */
export function legacyApiRedirect(pathname: string, search = ""): string | null {
  return movedPath(MOVED_API_PREFIXES, pathname, search);
}

export async function legacyApiRoutes({ res, pathname, url, method }: RouteCtx): Promise<void> {
  if (method === "OPTIONS") return;
  const target = legacyApiRedirect(pathname, url.search);
  if (target === null) return;
  res.writeHead(308, movedPageHeaders(target));
  res.end();
}
