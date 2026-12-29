// exit-for-update.ts — the update script asking this server to stop for its
// restart, so the way out (shutdown.ts) runs instead of a forced kill.
//
// POST /api/update/exit-for-update (system-routes.ts). Windows has no signal an
// update script can send that Node turns into the way out: Stop-Process ends the
// process outright. So every update script asks here first, waits for the exit
// (EXIT_WAIT_SEC), and only then forces.
//
// Who may ask, checked in this order, each refusal said on an [updater] line:
// 1. A caller on this machine, decided by the socket's own remote address. No
//    header is read for it (X-Forwarded-For, Forwarded, Origin, Host and
//    Sec-Fetch-* are all a client's to write), and the machine's LAN address is
//    not loopback, so a request to it from this machine is refused too.
// 2. While this server's own update run is in progress (the updater spawned a
//    script and has not seen it fail or defer, or it still runs): 409 otherwise.
// 3. Presenting the run's token in the X-Stage-Update-Token header. The token
//    is 32 random bytes made as the updater spawns the script, kept in memory,
//    handed to the script in its environment only, compared in constant time
//    (secretsMatch), and taken by the first call that is accepted.
// 4. While nothing holds a restart (restartLock): 409, and the token is not
//    taken: the script leaves the restart pending and does not ask again.

import crypto from "node:crypto";
import type http from "node:http";

import { isLoopbackAddress } from "../port-holder.js";
import { secretsMatch } from "../secret-compare.js";

/** The header the script presents the token in. Never a query parameter: a URL is logged. */
export const EXIT_TOKEN_HEADER = "x-stage-update-token";

/** The reply an accepted request gets; the scripts count only this as asked. */
export const EXIT_ACCEPTED = { exiting: true } as const;

/** One update run's token: made as the script is spawned, taken by the first accepted request. */
export class ExitTicket {
  private token: string | null = null;

  /** A new token for a new run, replacing any earlier run's. */
  issue(): string {
    this.token = crypto.randomBytes(32).toString("hex");
    return this.token;
  }

  /** Whether `presented` is this run's token, not yet taken. Constant time. */
  matches(presented: string): boolean {
    return this.token !== null && secretsMatch(presented, this.token);
  }

  /** Spend the token: the next request with it is refused. */
  take(): void {
    this.token = null;
  }
}

/** Why a request was refused, as the reply's `reason` field: the scripts tell a held
 *  restart (leave it pending) from no update running (stop the server as before). */
export type ExitRefusal = "not-local" | "no-update" | "bad-token" | "restart-held";

export type ExitAnswer = { ok: true } | { ok: false; status: 403 | 409; code: ExitRefusal; reason: string };

/** What decides an answer, so the decision runs under test without a server. */
export interface ExitAsk {
  req: http.IncomingMessage;
  runInProgress: boolean;
  lock: { active: boolean; reasons: string[] };
  ticket: ExitTicket;
}

/** The answer to a request to stop for an update; an accepted one has taken the token. */
export function answerExitForUpdate({ req, runInProgress, lock, ticket }: ExitAsk): ExitAnswer {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return { ok: false, status: 403, code: "not-local", reason: "it did not come from this machine" };
  if (!runInProgress) return { ok: false, status: 409, code: "no-update", reason: "no update is running" };
  const presented = req.headers[EXIT_TOKEN_HEADER];
  if (typeof presented !== "string" || !ticket.matches(presented)) return { ok: false, status: 403, code: "bad-token", reason: "its token is missing, not this update's, or already used" };
  if (lock.active) return { ok: false, status: 409, code: "restart-held", reason: `a restart is held (${lock.reasons.join(", ")})` };
  ticket.take();
  return { ok: true };
}
