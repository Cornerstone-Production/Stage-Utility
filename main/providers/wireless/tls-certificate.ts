// tls-certificate.ts — the TLS connections to a Spectera base station.
//
// A base station answers with a certificate it made itself, which no CA has
// signed, and which outlives its validity dates: a factory certificate is not
// renewed until a reset, and a Pi's clock can be wrong. Node's own check refuses
// all of that before anything can be learned or compared. So every connection
// here is made with that check off, in one place (connectUnverified), and the
// remembered public key decides instead: the reader hangs up as soon as it has
// the certificate, and the pinned agent hands a connection to an HTTP request
// only when the presented key is the remembered one. Nothing is written before
// that decision. The pin is the key; the certificate's SHA-256 is what is shown.

import { createHash, X509Certificate } from "node:crypto";
import * as https from "node:https";
import type { Duplex } from "node:stream";
import * as tls from "node:tls";

import type { StoredTlsPin, TlsPin } from "../../types/devices.js";

/** A certificate as the driver compares and remembers it. */
export interface PresentedCertificate {
  pem: string;
  /** The certificate's SHA-256, colon hex: tells two certificates apart. */
  certSha256: string;
  /** The SHA-256 of its public key: the same across a re-issue for the same key. */
  spkiSha256: string;
  /** When it became valid, ISO. */
  validFrom: string;
}

/** A certificate's SHA-256 as fingerprint256 gives it: 32 colon-separated upper-case hex bytes. */
export const SHA256_FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

function describe(cert: X509Certificate): PresentedCertificate {
  return {
    pem: cert.toString(),
    certSha256: cert.fingerprint256,
    spkiSha256: createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("hex"),
    validFrom: cert.validFromDate.toISOString(),
  };
}

/**
 * A certificate from its PEM, its fingerprints worked out here. Throws when the
 * text is not a certificate. Fingerprints are never taken from anywhere else:
 * one stored beside the certificate could claim a key it does not match.
 */
export function certificateFromPem(pem: string): PresentedCertificate {
  return describe(new X509Certificate(pem));
}

/** `cert` remembered, trusted since `trustedAt`. */
export function pinOf(cert: PresentedCertificate, trustedAt: string): TlsPin {
  return { certPem: cert.pem, certSha256: cert.certSha256, spkiSha256: cert.spkiSha256, trustedAt };
}

/** A pin as a file keeps it: the certificate and its date, never its fingerprints. */
export function toStoredPin(pin: StoredTlsPin): StoredTlsPin {
  return { certPem: pin.certPem, trustedAt: pin.trustedAt };
}

/** Whether `stored` has the shape of a stored pin: certificate text and a date. It may still not be a certificate. */
function isStoredPinShape(stored: unknown): stored is StoredTlsPin {
  if (!stored || typeof stored !== "object") return false;
  const { certPem, trustedAt } = stored as Record<string, unknown>;
  return typeof certPem === "string" && typeof trustedAt === "string";
}

/**
 * Which key a stored pin requires, for deciding where a password may go: its
 * SHA-256; "unreadable" for anything else stored there, null and a lost shape
 * included, which requires no key at all (nothing is sent until one is
 * trusted) and so is a key of its own, unlike none and unlike every real one;
 * null only for no pin, as load reads it.
 */
export function storedPinKey(stored: unknown): string | null {
  if (stored === undefined) return null;
  return pinFromStored(stored)?.spkiSha256 ?? "unreadable";
}

/**
 * A remembered certificate with its fingerprints, from what a store or a caller
 * holds (`{ certPem, trustedAt }`), or null when that is not a certificate. The
 * fingerprints are always worked out again here: see certificateFromPem.
 */
export function pinFromStored(stored: unknown): TlsPin | null {
  if (!isStoredPinShape(stored)) return null;
  try {
    return pinOf(certificateFromPem(stored.certPem), stored.trustedAt);
  } catch {
    return null; // not a certificate: the caller decides what that means
  }
}

/** What a refused connection carries: the certificate presented instead, so
 *  the caller needs no second read to say what it was. */
export interface NotRemembered extends Error {
  code: typeof NOT_REMEMBERED;
  presented: PresentedCertificate;
}
const NOT_REMEMBERED = "ERR_CERTIFICATE_NOT_REMEMBERED";

/** The certificate a refused connection was presented, or null for any other failure. */
export function presentedInstead(err: unknown): PresentedCertificate | null {
  return (err as Partial<NotRemembered> | null)?.code === NOT_REMEMBERED ? (err as NotRemembered).presented : null;
}

/**
 * A TLS connection to `host:port` with Node's certificate check off (see the
 * header). `decide` is called once: with the certificate when the handshake
 * completes, or with the failure (no answer within `timeoutMs`, the TCP connect
 * included; a failed handshake). `keep()` takes the connection over from the
 * timeout, for a caller that goes on using it.
 */
function connectUnverified(
  host: string,
  port: number,
  timeoutMs: number,
  decide: (err: Error | null, cert: PresentedCertificate | null) => void,
): { socket: tls.TLSSocket; keep: () => void } {
  let decided = false;
  const once = (err: Error | null, cert: PresentedCertificate | null) => {
    if (decided) return;
    decided = true;
    decide(err, cert);
  };
  const socket = tls.connect(
    { host, port, timeout: timeoutMs, rejectUnauthorized: false },
    () => {
      const peer = socket.getPeerX509Certificate();
      let cert: PresentedCertificate;
      try {
        // In a socket callback, so a certificate that cannot be described (a key
        // type that cannot be exported) is this connection's failure, not an uncaught one.
        if (!peer) throw new Error("the server presented no certificate");
        cert = describe(peer);
      } catch (err) {
        socket.destroy();
        once(err instanceof Error ? err : new Error(String(err)), null);
        return;
      }
      once(null, cert);
    },
  );
  const onTimeout = () => socket.destroy(new Error(`no answer within ${timeoutMs / 1000}s`));
  socket.on("timeout", onTimeout);
  // Stays on: an error after the decision has nobody else to go to on a socket
  // that was closed, and one that was kept gets HTTP's own listener as well.
  socket.on("error", (err) => once(err, null));
  return {
    socket,
    keep: () => {
      socket.setTimeout(0);
      socket.removeListener("timeout", onTimeout);
    },
  };
}

/**
 * The certificate `host:port` presents. Rejects when nothing answers within
 * `timeoutMs`, the TCP connect included, or the handshake fails.
 */
export function readPresentedCertificate(host: string, port: number, timeoutMs: number): Promise<PresentedCertificate> {
  return new Promise((resolve, reject) => {
    const { socket } = connectUnverified(host, port, timeoutMs, (err, cert) => {
      if (err || !cert) return reject(err ?? new Error("no certificate"));
      // end(), not destroy(): destroy() can drop the handshake's last flight
      // unsent, and a device then logs a failed handshake on every read. A peer
      // that never closes its side is ended by the timeout.
      socket.end();
      resolve(cert);
    });
  });
}

/**
 * The agent every credentialed request to a base station goes through: a
 * connection is handed to its request only when the presented key is
 * `spkiSha256` (see the header), and the certificate is reported through
 * `onMatch`. Anything else fails the request with NotRemembered, carrying what
 * was presented. keepAlive is off: every request is its own connection and check.
 */
export class PinnedAgent extends https.Agent {
  /** Connections still in their handshake, which no request holds yet. */
  private readonly handshaking = new Set<tls.TLSSocket>();

  constructor(
    readonly spkiSha256: string,
    private readonly timeoutMs: number,
    private readonly onMatch: (cert: PresentedCertificate) => void,
  ) {
    super({ keepAlive: false });
  }

  override createConnection(options: https.RequestOptions, callback?: (err: Error | null, stream: Duplex) => void): undefined {
    const host = options.host ?? "localhost";
    const port = Number(options.port ?? 443);
    const { socket, keep } = connectUnverified(host, port, this.timeoutMs, (err, cert) => {
      this.handshaking.delete(socket);
      if (err || !cert) return callback?.(err ?? new Error("no certificate"), socket);
      if (cert.spkiSha256 !== this.spkiSha256) {
        socket.end();
        const refused = Object.assign(new Error(`presented a certificate for another key (${cert.certSha256.slice(0, 11)}…)`), {
          code: NOT_REMEMBERED,
          presented: cert,
        });
        return callback?.(refused, socket);
      }
      keep();
      this.onMatch(cert);
      callback?.(null, socket);
    });
    this.handshaking.add(socket);
    return undefined;
  }

  /** Close every connection still in its handshake: the requests they were
   *  for have been hung up on, and nothing would close them before the timeout. */
  abortHandshakes(): void {
    for (const socket of this.handshaking) socket.destroy();
    this.handshaking.clear();
  }
}
