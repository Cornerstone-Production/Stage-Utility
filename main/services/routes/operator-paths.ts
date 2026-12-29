// Which URLs belong to the operator app (app.html) rather than the kiosk
// (index.html).

/** Top-level operator surfaces. Nested paths under each are also claimed. */
export const OPERATOR_PATHS = [
  "/history",
  "/baptism",
  "/patch",
  "/stageplots",
  "/servicecue",
  "/automation",
  "/plan",
  "/screens",
  "/mic-slots",
  "/video-feeds",
  "/resi",
  // A direct load of /consoles needs this entry to get the operator bundle.
  "/consoles",
  // Kept so the paths they replaced still redirect rather than 404.
  "/views",
  "/displays",
  "/scriptview",
  // The settings panel is no longer its own document; /settings and everything
  // under it are routes in the operator app.
  "/settings",
] as const;

export function isOperatorPath(pathname: string): boolean {
  const clean = pathname.split("?")[0].split("#")[0];
  // Match "/" exactly because it prefixes every other path.
  if (clean === "" || clean === "/") return true;
  return OPERATOR_PATHS.some(
    (p) => clean === p || clean === `${p}/` || clean.startsWith(`${p}/`),
  );
}

export const MOVED_PAGE_PREFIXES: readonly (readonly [from: string, to: string])[] = [
  ["/scriptview", "/servicecue"],
];

export function legacyPageRedirect(pathname: string, search = ""): string | null {
  return movedPath(MOVED_PAGE_PREFIXES, pathname, search);
}

/** A moved prefix must be followed by a slash or the end of the path. */
export function movedPath(
  moved: readonly (readonly [from: string, to: string])[],
  pathname: string,
  search = "",
): string | null {
  for (const [from, to] of moved) {
    if (pathname === from || pathname.startsWith(`${from}/`)) {
      return `${to}${pathname.slice(from.length)}${search}`;
    }
  }
  return null;
}
