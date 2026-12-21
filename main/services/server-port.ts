// The server and dev proxy share one port rule. Keep it dependency-free because
// vite.config.ts imports it at config time to proxy /api.

/** The default when nothing is set. Every install and every doc names this. */
export const DEFAULT_SERVER_PORT = 8788;

const warned = new Set<string>();

/**
 * The port the server binds and the dev proxy forwards to.
 *
 * Unset or blank falls back to the default silently. A set value must be
 * digits only and 1-65535: anything else (`8799x`, `99999`, `0`, `-1`) falls
 * back too, with ONE `[server]` line naming the bad value and the port used.
 * `listen(99999)` throws at boot and the service manager restarts the process
 * in a loop; `Number("8799x")` is NaN, which used to fall back without a word.
 * Port 0 means "any free port" to the OS and would put the server somewhere
 * nobody is looking.
 */
export function serverPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.STAGE_UTILITY_PORT;
  const text = raw?.trim() ?? "";
  if (text === "") return DEFAULT_SERVER_PORT;
  const port = /^\d{1,5}$/.test(text) ? Number(text) : 0;
  if (port >= 1 && port <= 65535) return port;
  // Several callers (server, updater, dev proxy) ask; say it once per value.
  if (!warned.has(text)) {
    warned.add(text);
    // JSON.stringify keeps a hostile value on one line.
    console.warn(
      `[server] STAGE_UTILITY_PORT=${JSON.stringify(text.slice(0, 40))} is not a port (digits only, 1-65535); using ${DEFAULT_SERVER_PORT}`,
    );
  }
  return DEFAULT_SERVER_PORT;
}
