// tls-certificate.ts — what certificate a TLS server presents, read without trusting it.
//
// A Spectera base station answers with a certificate it made itself, which no
// CA has signed, so Node's checks refuse it before anything can be learned from
// it: a custom checkServerIdentity is never even called. Remembering that
// certificate on first use therefore takes one handshake with the checks off.
// This module is that handshake and nothing else. It carries no credential,
// writes no application data, hangs up as soon as the handshake completes, and
// its answer is only ever compared with, or stored as, the certificate the
// driver then requires: no request is sent on the strength of it.

import { createHash, X509Certificate } from "node:crypto";
import * as tls from "node:tls";

import type { TlsPin } from "../../types/devices.js";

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

/**
 * A remembered certificate with its fingerprints, from what a store or a caller
 * holds (`{ certPem, trustedAt }`), or null when that is not a certificate. The
 * fingerprints are always worked out again here: see certificateFromPem.
 */
export function pinFromStored(stored: unknown): TlsPin | null {
  if (!stored || typeof stored !== "object") return null;
  const { certPem, trustedAt } = stored as Record<string, unknown>;
  if (typeof certPem !== "string" || typeof trustedAt !== "string") return null;
  try {
    const cert = certificateFromPem(certPem);
    return { certPem: cert.pem, certSha256: cert.certSha256, spkiSha256: cert.spkiSha256, trustedAt };
  } catch {
    return null; // not a certificate: the caller decides what that means
  }
}

/**
 * The certificate `host:port` presents. Rejects when nothing answers within
 * `timeoutMs`, the TCP connect included, or the handshake fails.
 */
export function readPresentedCertificate(host: string, port: number, timeoutMs: number): Promise<PresentedCertificate> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      {
        host,
        port,
        // As an option, not setTimeout() afterwards: the option also covers the
        // TCP connect, which is where a powered-off box behind a router hangs.
        timeout: timeoutMs,
        // Off, for this handshake only, because a self-signed certificate cannot
        // be read with it on (see the header). No application data is sent on
        // this socket, which is closed in the callback below; credentialed
        // requests verify against the certificate this returns, with the checks on.
        rejectUnauthorized: false,
      },
      () => {
        const cert = socket.getPeerX509Certificate();
        // end(), not destroy(): destroy() can drop the handshake's last flight
        // unsent, and a device then logs a failed handshake on every read. A
        // peer that never closes its side is ended by the timeout below.
        socket.end();
        if (!cert) return reject(new Error("the server presented no certificate"));
        // In a socket callback, so a certificate this cannot describe (a key
        // type it cannot export) is the read's failure, not an uncaught one.
        try {
          resolve(describe(cert));
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      },
    );
    socket.once("timeout", () => socket.destroy(new Error(`no answer within ${timeoutMs / 1000}s`)));
    socket.on("error", reject);
  });
}
