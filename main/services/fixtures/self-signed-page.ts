// self-signed-page.ts — HTTPS servers on certificates nothing trusts.
//
// What a firewall that intercepts TLS looks like from this server: the connection
// is answered, with a certificate of the firewall's own. And what a Spectera base
// station looks like: a certificate it made itself, which can be re-issued for
// the same key, or replaced by one for another key after a factory reset. Every
// key and certificate is made for the run by openssl, so none is kept in the
// repository, and Node refuses them with its real errors, on the real paths.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import type * as http from "node:http";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

/** A private key and a certificate for it, as PEM. */
export interface CertificatePair {
  key: string;
  cert: string;
}

/**
 * A certificate made for this run. With `key`, it is issued for that key again:
 * the same public key under a new serial, as a device re-issuing its own
 * certificate would. With `expired`, it was valid only in 2020, as the factory
 * certificate of a base station nobody has reset in years can be. A fresh key
 * otherwise. `openssl ca` makes the expired one: it is the way to set both dates
 * that every OpenSSL on a runner has.
 */
export function makeCertificate(opts: { key?: string; expired?: boolean } = {}): CertificatePair {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "su-self-signed-"));
  const at = (name: string) => path.join(dir, name);
  const openssl = (...args: string[]) => execFileSync("openssl", args, { stdio: "ignore", cwd: dir });
  try {
    if (opts.key) fs.writeFileSync(at("key.pem"), opts.key);
    else openssl("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-out", at("key.pem"));
    if (opts.expired) {
      fs.writeFileSync(at("index.txt"), "");
      fs.writeFileSync(at("ca.cnf"), "[ca]\ndefault_ca=d\n[d]\ndatabase=index.txt\nnew_certs_dir=.\npolicy=p\ndefault_md=sha256\nrand_serial=yes\n[p]\ncommonName=supplied\n");
      openssl("req", "-new", "-key", at("key.pem"), "-subj", "/CN=localhost", "-out", at("req.csr"));
      openssl("ca", "-batch", "-notext", "-config", at("ca.cnf"), "-selfsign", "-keyfile", at("key.pem"), "-in", at("req.csr"), "-startdate", "20200101000000Z", "-enddate", "20210101000000Z", "-out", at("cert.pem"));
    } else {
      openssl("req", "-x509", "-key", at("key.pem"), "-subj", "/CN=localhost", "-days", "1", "-out", at("cert.pem"));
    }
    return { key: fs.readFileSync(at("key.pem"), "utf8"), cert: fs.readFileSync(at("cert.pem"), "utf8") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A request that got past the handshake, as the server saw it. */
export interface SeenRequest {
  method: string;
  url: string;
  /** The Authorization header, or null when there was none. */
  authorization: string | null;
}

export interface SelfSignedServer {
  /** `https://localhost:<port>`. */
  origin: string;
  port: number;
  /** Every request that got past the handshake, in order. */
  requests: SeenRequest[];
  /** Present `pair` from the next connection on, as a device whose certificate changed. */
  present(pair: CertificatePair): void;
  /** How many connections are open: none once a client has hung up and every
   *  request it sent has been recorded. */
  openConnections(): Promise<number>;
  close(): Promise<void>;
}

export interface SelfSignedPage {
  /** `https://localhost:<port>`. */
  origin: string;
  /** How many requests got past the handshake: none should. */
  requests: number;
  close(): Promise<void>;
}

/**
 * An HTTPS server on `pair` (a certificate made for this run unless given),
 * answering with `handler`. The page below is this with a 403 block page; a
 * caller that needs a real answer (an event stream, say) passes its own.
 * `close()` also drops open connections, so a held-open stream cannot keep the
 * run alive.
 */
export async function startSelfSignedServer(handler: http.RequestListener, pair: CertificatePair = makeCertificate()): Promise<SelfSignedServer> {
  const requests: SeenRequest[] = [];
  const server = https.createServer(pair, (req, res) => {
    requests.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization ?? null });
    handler(req, res);
  });
  // Every address, so "localhost" reaches it whichever family it resolves to first.
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `https://localhost:${port}`,
    port,
    requests,
    present: (next) => server.setSecureContext(next),
    openConnections: () => new Promise((resolve, reject) => server.getConnections((err, n) => (err ? reject(err) : resolve(n)))),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export async function startSelfSignedPage(): Promise<SelfSignedPage> {
  // What the firewall's block page answers, should a request ever get this far.
  const server = await startSelfSignedServer((_req, res) => res.writeHead(403, { "Content-Type": "text/html" }).end("<h1>Blocked</h1>"));
  return {
    origin: server.origin,
    get requests() {
      return server.requests.length;
    },
    close: () => server.close(),
  };
}
