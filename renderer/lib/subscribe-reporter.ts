// One channel-filter report in flight at a time, per client.
//
// The server overwrites a client's filter with whichever report it handles last,
// and reports sent in parallel travel over several HTTP/1.1 connections, so they
// are handled in no particular order. A mount burst sends dozens; a stale one that
// lands last drops every channel added after it, and a widget on such a channel
// never receives a push until the next subscribe change — on a quiet page, never.
//
// So: send one, and while it is out only note that something changed. When it
// settles, send a single trailing report built from the channels as they are THEN.
// A failed report still releases the trailing one, so a transient error cannot
// freeze the filter. With none waiting it is sent again: the server sends a client
// it has no report from every channel but the ones a page must name to be given.

/**
 * How long a report may take before it is abandoned. One in flight at a time
 * means a request that never settles would hold every later report back, so a
 * sender with no timeout of its own must pass this one. api.ts's `post` already
 * has its own, the same 15 s.
 */
export const SUBSCRIBE_REPORT_TIMEOUT_MS = 15_000;

/** How long after a failed report it is sent again. */
export const SUBSCRIBE_RETRY_MS = 10_000;

export interface SubscribeReporter {
  /** Ask for the current channel set to be reported. Cheap to call repeatedly. */
  report: () => void;
}

export function createSubscribeReporter(
  channels: () => string[],
  send: (channels: string[]) => Promise<unknown>,
  onFailure: (err: unknown) => void,
): SubscribeReporter {
  let inFlight = false;
  let pending = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function sendNow(): void {
    inFlight = true;
    clearTimeout(retry);
    let request: Promise<unknown>;
    try {
      request = send(channels());
    } catch (err) {
      request = Promise.reject(err);
    }
    request
      .catch((err: unknown) => {
        onFailure(err);
        retry = setTimeout(report, SUBSCRIBE_RETRY_MS);
        // Under Node, a retry that keeps failing must not hold a finished test's process open.
        if (typeof retry === "object") retry.unref();
      })
      .finally(() => {
        inFlight = false;
        if (pending) {
          pending = false;
          sendNow();
        }
      });
  }

  function report(): void {
    if (inFlight) pending = true;
    else sendNow();
  }

  return { report };
}
