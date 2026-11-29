import { reportFailure } from "./report-failure";

/** Tell the operator a per-browser choice was not kept, and put it on /log (the value in use is
 *  unchanged for this visit). Takes what `storeFailure` returns: nothing to say for null. Kept out
 *  of safe-storage.ts, which the public page bundles and which must not pull in the toast kit. */
export function toastStoreFailure(err: Error | null): void {
  if (err) reportFailure("history", "remember that choice", err);
}
