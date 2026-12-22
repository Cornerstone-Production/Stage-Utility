// vite-browser-only.ts — a build that pulls a Node built-in into a page fails.
//
// The renderer imports modules from main/services (restore-check.ts through the
// stores whose rules it shares, layout-walk.ts, and more). When one of them
// imports `node:…`, Vite replaces it with an empty stub for the browser and
// says so in one warning line, and the build succeeds. The page then throws on
// load: restore-check.ts once imported node:async_hooks, and every operator page
// went blank with "AsyncLocalStorage is not a constructor" while the whole test
// suite, which runs the renderer under Node, stayed green.
//
// A module of its own for the same reason as vite-aliases.ts: two configs need
// it, and neither can import the other.

import type { BuildOptions } from "vite";

type OnLog = NonNullable<NonNullable<BuildOptions["rollupOptions"]>["onLog"]>;

/** The phrase Vite's resolver logs for a Node built-in it stubbed out. */
const EXTERNALIZED = "has been externalized for browser compatibility";

/** `build.rollupOptions.onLog`: refuse a Node built-in in a browser bundle; pass every other log on. */
export const refuseNodeBuiltins: OnLog = (level, log, handler) => {
  if (log.message.includes(EXTERNALIZED)) {
    // Thrown, not handed on as an "error" log: the bundler prints that and
    // still exits 0.
    throw new Error(`${log.message} A page cannot run a Node built-in: keep node: imports out of every module the renderer imports.`);
  }
  handler(level, log);
};
