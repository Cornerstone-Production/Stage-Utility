// Reading the certificate a base station presents, and nothing else.
//
// The read is the one connection in main/ made with certificate checks off, so
// what it must never do is the point: send a byte of application data, or let a
// request through. A plain TLS server stands in, so any byte the read wrote
// after the handshake would arrive as data, and an HTTPS server too, so a
// request would be counted. Certificates and keys are made for the run.

import assert from "node:assert/strict";
import * as net from "node:net";
import * as tls from "node:tls";
import { X509Certificate } from "node:crypto";
import { after, before, describe, it } from "node:test";

import { makeCertificate, startSelfSignedServer, type CertificatePair, type SelfSignedServer } from "../../services/fixtures/self-signed-page.js";
import { certificateFromPem, readPresentedCertificate } from "./tls-certificate.js";

describe("reading a presented certificate", () => {
  let pair: CertificatePair;
  let station: SelfSignedServer;
  before(async () => {
    pair = makeCertificate();
    station = await startSelfSignedServer((_req, res) => res.writeHead(200).end(), pair);
  });
  after(() => station.close());

  it("reads the certificate the server presents, and no request reaches it", async () => {
    const read = await readPresentedCertificate("localhost", station.port, 5_000);
    const expected = new X509Certificate(pair.cert);
    assert.equal(read.certSha256, expected.fingerprint256);
    assert.equal(read.pem.trim(), pair.cert.trim());
    assert.equal(read.validFrom, expected.validFromDate.toISOString());
    await new Promise((r) => setTimeout(r, 100)); // a request sent with the read would have arrived by now
    assert.equal(station.requests.length, 0, `the read made a request: ${JSON.stringify(station.requests)}`);
  });

  it("writes no application data after the handshake", async () => {
    let bytes = 0;
    let handshakes = 0;
    const server = tls.createServer(pair, (socket) => {
      handshakes++;
      socket.on("data", (chunk: Buffer) => (bytes += chunk.length));
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    try {
      await readPresentedCertificate("localhost", (server.address() as net.AddressInfo).port, 5_000);
      await new Promise((r) => setTimeout(r, 100)); // anything written would have arrived by now
      assert.equal(handshakes, 1, "the handshake never completed, so this case proves nothing");
      assert.equal(bytes, 0, "the read sent application data to a server it had not checked");
    } finally {
      server.close();
    }
  });

  it("tells a re-issue for the same key from a certificate for another key", async () => {
    const reissued = makeCertificate({ key: pair.key });
    const other = makeCertificate();
    const [first, again, different] = [certificateFromPem(pair.cert), certificateFromPem(reissued.cert), certificateFromPem(other.cert)];
    assert.notEqual(again.certSha256, first.certSha256, "the re-issue is the same certificate, so this case proves nothing");
    assert.equal(again.spkiSha256, first.spkiSha256, "a re-issue for the same key reads as a different key");
    assert.notEqual(different.spkiSha256, first.spkiSha256, "a certificate for another key reads as the same key");
  });

  it("refuses text that is not a certificate", () => {
    assert.throws(() => certificateFromPem("-----BEGIN CERTIFICATE-----\nnot one\n-----END CERTIFICATE-----"));
  });

  it("rejects at once on a closed port", async () => {
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, resolve));
    const port = (closed.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    await assert.rejects(readPresentedCertificate("localhost", port, 5_000), (err: NodeJS.ErrnoException) => err.code === "ECONNREFUSED");
  });

  it("rejects within the timeout when the listener never answers the handshake", async () => {
    const held: net.Socket[] = [];
    const silent = net.createServer((socket) => held.push(socket));
    await new Promise<void>((resolve) => silent.listen(0, resolve));
    try {
      const started = Date.now();
      await assert.rejects(readPresentedCertificate("localhost", (silent.address() as net.AddressInfo).port, 200), /no answer within 0.2s/);
      assert.ok(Date.now() - started < 2_000, "the read outlived its timeout");
    } finally {
      for (const s of held) s.destroy();
      silent.close();
    }
  });
});
