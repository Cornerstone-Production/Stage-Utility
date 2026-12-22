// data-archive-request.ts — the two archive POSTs (inspect, import), as one request.
//
// STOPGAP, not the home. These belong in lib/api.ts as `archive:inspect` and
// `archive:import` channels on its raw-upload path, which gives a body-less
// error shape, a timeout and the shared-read invalidation a write needs. api.ts
// has no such channel yet, so this uses its pieces (fetchWithin, asWrite) and
// keeps what the panel was missing: read the status BEFORE the body (a proxy's
// HTML 502 is not JSON and used to surface as "Unexpected token <"), and bound
// the wait, body included, so `busy` ends.

import { asWrite, bodyWithin, fetchWithin, isTimeoutError } from "../../lib/api";

/** An archive can be large, and a Pi writes slowly; but not for ever. */
const ARCHIVE_TIMEOUT_MS = 300_000;

export function postArchive<T>(
  path: "/api/archive/inspect" | "/api/archive/import",
  body: ArrayBuffer,
  { headers, failure, timeoutMs = ARCHIVE_TIMEOUT_MS }: { headers?: Record<string, string>; failure: string; timeoutMs?: number },
): Promise<T> {
  const onTimeout = (cause: unknown) =>
    new Error(`${failure} The server did not answer in time; it may still be working, so reload and check before trying again.`, { cause });
  // A write like any other, so a shared read already on its way is not joined across it.
  return asWrite(async () => {
    const res = await fetchWithin(path, { method: "POST", headers, body }, timeoutMs, onTimeout);
    // The routes answer JSON on their own errors; a proxy or a crash does not. The same
    // timeout that bounded the fetch also cuts a body still arriving, and that is a
    // timeout, not an unreadable answer.
    let parsed: unknown = null;
    try {
      parsed = await bodyWithin(() => res.json() as Promise<unknown>, onTimeout);
    } catch (err) {
      if (isTimeoutError(err)) throw err;
    }
    if (!res.ok) {
      const reason = (parsed as { error?: unknown } | null)?.error;
      throw new Error(typeof reason === "string" ? reason : `${failure} (HTTP ${res.status})`);
    }
    if (parsed === null) throw new Error(`${failure} The server's answer was not readable.`);
    return parsed as T;
  });
}
