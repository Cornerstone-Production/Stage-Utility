// What to tell an operator before an action that exits the server.
//
// Every "restart" in this app is `process.exit(0)` plus a service manager
// starting us again. Where there is no service manager — a checkout somebody
// runs by hand — the exit is the whole story: the server stops and stays
// stopped, while the dialog that authorised it promised "a few seconds".
//
// That is exactly how it read from outside: a config restore on a hand-run
// checkout applied every file, answered `{ ok: true, restarting: true }`, exited
// zero, and left a log that simply stopped mid-sentence. The only available
// reading was that it had crashed. It had not crashed; nothing was watching.
//
// Four actions exit this way — a config import, a snapshot recall, an update,
// and the Restart button — so the sentence lives here once rather than being
// written four times and kept in step by luck.

import type { ClearedCredential } from "@main/services/restore-credentials";
import { joinWithAnd } from "./join-with-and";

/**
 * The consequence, in the operator's terms.
 *
 * @param selfRecovers `UpdateStatus.selfRecovers`. `undefined` means an older
 *   server that does not report it; treated as "it will come back", which is
 *   what every supervised install does and what the UI said before this existed.
 */
export function restartConsequence(selfRecovers: boolean | undefined): string {
  return selfRecovers === false
    ? "The server will then STOP. This copy is run by hand rather than by a service manager, so nothing will start it again — you will need to start it yourself."
    : "The displays go blank and reload for a few seconds while the server restarts.";
}

/** The toast after the action has been accepted, matching the same fact. */
export function restartOutcome(selfRecovers: boolean | undefined, done: string, relaunchFailure?: string): string {
  if (selfRecovers === false) return `${done} The server has now stopped — start it again to finish.`;
  // A supervised server that could not arrange its own relaunch: it IS going
  // down, and whether it comes back is up to launchd.
  if (relaunchFailure) {
    return `${done} The server is restarting, but it could not arrange its own relaunch (${relaunchFailure}). If it does not come back, start it again by hand.`;
  }
  return `${done} The server is restarting.`;
}

/** How many credentials each sentence of the toast after a restore names; the rest are counted. */
const CLEARED_NAMED = 5;

/** "A", "A and B", up to five, then "A, B, C, D, E and 2 more". */
function namesOf(cleared: readonly ClearedCredential[]): string {
  const names = cleared.map((c) => c.name);
  if (names.length <= CLEARED_NAMED) return joinWithAnd(names);
  return `${names.slice(0, CLEARED_NAMED).join(", ")} and ${names.length - CLEARED_NAMED} more`;
}

/**
 * The toast after a restore that cleared stored credentials the operator can
 * enter again (the reply's `credentialsCleared`): one sentence per reason
 * present, each naming only its own. A snapshot carries no secrets, so one whose
 * address the restore changed was cleared rather than sent there; one whose saved
 * settings could not be read, or whose base station's certificate changed, says
 * that instead.
 */
export function clearedCredentialsMessage(cleared: readonly ClearedCredential[]): string {
  const of = (reason: ClearedCredential["reason"]) => cleared.filter((c) => c.reason === reason);
  const sentences: string[] = [];
  const moved = of("moved");
  if (moved.length === 1) {
    sentences.push(`Enter the password or key for ${namesOf(moved)} again. The restore cleared it so it could not be sent to a different address.`);
  } else if (moved.length > 1) {
    sentences.push(`Enter the passwords or keys for ${namesOf(moved)} again. The restore cleared them so they could not be sent to a different address.`);
  }
  const unreadable = of("unreadable");
  if (unreadable.length > 0) {
    const one = unreadable.length === 1;
    sentences.push(`The saved settings for ${namesOf(unreadable)} could not be read, so ${one ? "its password or key was" : "their passwords or keys were"} cleared; enter ${one ? "it" : "them"} again.`);
  }
  const certificate = of("certificate");
  if (certificate.length > 0) {
    const one = certificate.length === 1;
    sentences.push(`The ${one ? "certificate" : "certificates"} for ${namesOf(certificate)} changed, so ${one ? "its password was" : "their passwords were"} cleared; enter ${one ? "it" : "them"} again.`);
  }
  return sentences.join(" ");
}
