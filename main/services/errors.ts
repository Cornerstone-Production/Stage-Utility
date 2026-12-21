// errors.ts — what to show when something threw.

/**
 * The human-readable message from a caught value. Template literal, not String():
 * CodeQL reads String() into a reply as a stack trace; a Symbol would throw.
 */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "symbol" ? err.toString() : `${err as string}`;
}

/**
 * The service refused the credential sent (an HTTP 401). Its own type so a poll
 * drops a cached token on this and keeps it across a timeout or a 5xx, where
 * dropping it would only send the password again on every retry.
 */
export class CredentialsRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialsRejectedError";
  }
}

/** A caught value's errno code ("ENOENT", "EACCES"), when it carries one. */
export function errnoCode(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** Whether a failed file operation failed because the path does not exist —
 *  the one read failure that means "nothing there" rather than "could not look". */
export function isNotFound(err: unknown): boolean {
  return errnoCode(err) === "ENOENT";
}

/**
 * A caught value as an Error, for a caller that hands the failure back or
 * rejects with it: the value itself when it already is one, else an Error
 * carrying its message.
 */
export function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(errorMessage(err));
}

/** Node's codes for a certificate it would not trust: self-signed, an unknown issuer, expired or not yet valid,
 *  issued for another name, or swapped in by a firewall that intercepts TLS. */
const UNTRUSTED_CERTIFICATE_CODES: ReadonlySet<string> = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

/** The code, when a request failed over a certificate it would not trust. A failed fetch carries it on `cause`. */
export function untrustedCertificateCode(err: unknown): string | null {
  let e: unknown = err;
  for (let depth = 0; depth < 4 && typeof e === "object" && e !== null; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && UNTRUSTED_CERTIFICATE_CODES.has(code)) return code;
    e = (e as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * A caught FETCH failure. Node says "fetch failed" with the reason on `cause`;
 * `target` is added only when the message does not already name it.
 */
export function fetchFailureMessage(err: unknown, target: string): string {
  const top = errorMessage(err);
  const cause = err instanceof Error && err.cause !== undefined ? errorMessage(err.cause) : "";
  const said = cause && cause !== top ? cause : top === "fetch failed" ? `could not reach ${target}` : top;
  const address = target.replace(/^https?:\/\//, "");
  return said.includes(address) ? said : `${said} (${target})`;
}
