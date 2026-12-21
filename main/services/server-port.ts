// The server and dev proxy share one port rule. Keep it dependency-free because
// vite.config.ts imports it at config time to proxy /api.

/** The default when nothing is set. Every install and every doc names this. */
export const DEFAULT_SERVER_PORT = 8788;

/**
 * The port the server binds and the dev proxy forwards to.
 *
 * `Number("")` is 0 and `Number("nope")` is NaN, both falsy, so a blank or
 * unparseable value falls back rather than binding port 0 — which the OS reads
 * as "any free port" and would put the server somewhere nobody is looking.
 */
export function serverPort(env: NodeJS.ProcessEnv = process.env): number {
  return Number(env.STAGE_UTILITY_PORT) || DEFAULT_SERVER_PORT;
}
