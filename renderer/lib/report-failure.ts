// report-failure.ts — what a control does when a write the operator asked for
// did not land: tell them, and put it on /log.
//
// Both, always. A toast is gone in four seconds and a console line reaches
// nobody (see client-log.ts), while an operator debugging on Sunday morning
// reads /log. A failure that only did the first is a blank page the next day.
//
// The ONE reporter: a control that has its own wording keeps its toast and calls
// logFailure beside it; one that says "Could not ..." calls reportFailure.
//
// `what` and `detail` carry ids and key names, never a token, secret or address.

import { errorMessage } from "@main/services/errors";
import type { RecordingOpenError, ServiceIsLiveError } from "@main/services/history-edit";
import { toast } from "../components/ui";
import type { ApiError } from "./api";
import { logToServer } from "./client-log";

/** One line on /log: "could not {what} ({detail}): {why}". `what` finishes
 *  "could not ..." ("send that reply"); `detail` says which one, on the line only. */
export function logFailure(tag: string, what: string, err: unknown, detail?: string): void {
  logToServer(tag, `could not ${what}${detail ? ` (${detail})` : ""}: ${errorMessage(err)}`);
}

/** The toast "Could not {what}: {why}" and the log line, in the same words. */
export function reportFailure(tag: string, what: string, err: unknown, detail?: string): void {
  toast.error(`Could not ${what}: ${errorMessage(err)}`);
  logFailure(tag, what, err, detail);
}

/** The `code`s a History edit's 409 refusal carries. Typed from the server's own
 *  classes (a type import, erased from the bundle), so renaming one there breaks
 *  this list here. */
const REFUSAL_CODES: ReadonlySet<string | undefined> = new Set<ServiceIsLiveError["code"] | RecordingOpenError["code"]>([
  "live",
  "recording-open",
]);

/**
 * The server's sentence when `err` is a History edit it REFUSED because the
 * service is recording or its record is still open (409 `live` or
 * `recording-open`), else null. A refusal is the app working as designed: the
 * operator did nothing wrong and nothing broke, so it is read, not logged.
 */
export function refusalSentence(err: unknown): string | null {
  const refused = err as Partial<ApiError> | null;
  return refused?.status === 409 && REFUSAL_CODES.has(refused.code) ? errorMessage(err) : null;
}

/**
 * A History edit that did not land. A refusal toasts the server's sentence
 * alone and logs nothing; anything else toasts "{toastPrefix}: {why}" and goes
 * on /log, as logFailure does. Returns whether it was a refusal, for a caller
 * with more to put back.
 */
export function reportEditFailure(tag: string, what: string, err: unknown, toastPrefix: string, detail?: string): boolean {
  const sentence = refusalSentence(err);
  if (sentence !== null) {
    toast.error(sentence);
    return true;
  }
  toast.error(`${toastPrefix}: ${errorMessage(err)}`);
  logFailure(tag, what, err, detail);
  return false;
}
