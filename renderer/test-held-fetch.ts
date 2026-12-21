// A fetch stub that holds every request until the test releases it, so a test can
// choose the order responses land in. Records how many were ever in flight at
// once. Shared by the two subscribe-report tests (shared worker and api.ts).

export interface HeldRequest {
  url: string;
  body: string;
  signal: AbortSignal | undefined;
  respond: () => void;
  fail: (err: Error) => void;
}

export function heldFetch() {
  const outstanding: HeldRequest[] = [];
  const sent: HeldRequest[] = [];
  const state = {
    outstanding,
    sent,
    maxConcurrent: 0,
    /** Let promise continuations (the reporter's .finally) run. */
    settle: () => new Promise<void>((r) => setImmediate(r)),
    fetch: (url: string, init?: { body?: string; signal?: AbortSignal }) =>
      new Promise((resolve, reject) => {
        // Leaves the in-flight set exactly once, whichever way it ends: settled by the
        // test, or aborted. A second settle is a test bug and says so.
        let done = false;
        const leave = () => {
          outstanding.splice(outstanding.indexOf(req), 1);
          done = true;
        };
        const settleOnce = () => {
          if (done) throw new Error(`request already settled: ${req.url}`);
          leave();
        };
        const req: HeldRequest = {
          url: String(url),
          body: init?.body ?? "",
          signal: init?.signal,
          respond: () => {
            settleOnce();
            resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
          },
          fail: (err) => {
            settleOnce();
            reject(err);
          },
        };
        // A real fetch rejects with an AbortError and drops out of flight when aborted.
        const abort = () => {
          if (done) return;
          leave();
          reject(new DOMException("The operation was aborted.", "AbortError"));
        };
        if (init?.signal?.aborted) {
          done = true;
          reject(new DOMException("The operation was aborted.", "AbortError"));
          sent.push(req);
          return;
        }
        init?.signal?.addEventListener("abort", abort, { once: true });
        outstanding.push(req);
        sent.push(req);
        state.maxConcurrent = Math.max(state.maxConcurrent, outstanding.length);
      }),
  };
  return state;
}
