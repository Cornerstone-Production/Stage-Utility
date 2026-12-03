// Reading the certificate a base station presents, and the agent that requires it.
//
// The read is the one connection in main/ made with certificate checks off, so
// what it must never do is the point: send a byte of application data, or let a
// request through. A plain TLS server stands in, so any byte the read wrote
// after the handshake would arrive as data, and an HTTPS server too, so a
// request would be counted. Certificates and keys are made for the run.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as tls from "node:tls";
import { X509Certificate } from "node:crypto";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import ts from "typescript";

import { makeCertificate, startSelfSignedServer, type CertificatePair, type SelfSignedServer } from "../../services/fixtures/self-signed-page.js";
import * as https from "node:https";
import { certificateFromPem, PinnedAgent, presentedInstead, readPresentedCertificate, storedPinKey, type PresentedCertificate } from "./tls-certificate.js";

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

  it("gives every stored pin but none a key: unreadable ones, null included, a key of their own", () => {
    // Load treats anything but undefined as a remembered certificate; the
    // restore's password rule must read them the same way.
    assert.equal(storedPinKey(undefined), null);
    for (const damaged of [null, "garbage", { certPem: "x" }, { certPem: 42, trustedAt: "2026-09-14T10:00:00.000Z" }]) {
      assert.equal(storedPinKey(damaged), "unreadable", `${JSON.stringify(damaged)} read as no pin at all`);
    }
    assert.equal(storedPinKey({ certPem: pair.cert, trustedAt: "2026-09-14T10:00:00.000Z" }), certificateFromPem(pair.cert).spkiSha256);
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
      // Bounded here too, so a read with no timeout fails this case instead of hanging the file.
      const read = readPresentedCertificate("localhost", (silent.address() as net.AddressInfo).port, 200);
      const outcome = await Promise.race([
        read.then(() => "answered", (err: Error) => err.message),
        new Promise<string>((r) => setTimeout(() => r("still waiting after 3s"), 3_000)),
      ]);
      assert.match(outcome, /no answer within 0.2s/, `the read was not given up on: ${outcome}`);
    } finally {
      for (const s of held) s.destroy();
      silent.close();
    }
  });
});

describe("the pinned agent", () => {
  let pair: CertificatePair;
  let station: SelfSignedServer;
  before(async () => {
    pair = makeCertificate();
    station = await startSelfSignedServer((_req, res) => res.writeHead(200).end("ok"), pair);
  });
  after(() => station.close());

  const spki = (p: CertificatePair) => certificateFromPem(p.cert).spkiSha256;
  /** One request through an agent pinned to `pinned`, answered or failed. */
  function ask(agent: PinnedAgent, port: number): Promise<{ status: number } | { err: Error }> {
    return new Promise((resolve) => {
      const req = https.request({ host: "localhost", port, path: "/", headers: { Authorization: "Basic c2VjcmV0" }, agent }, (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0 });
      });
      req.on("error", (err) => resolve({ err }));
      req.end();
    });
  }

  it("connects to the remembered key: the certificate itself, one re-issued for it, and one long expired", async () => {
    for (const [what, presented] of [
      ["the certificate", pair],
      ["a re-issue", makeCertificate({ key: pair.key })],
      ["an expired certificate (2020)", makeCertificate({ key: pair.key, expired: true })],
    ] as const) {
      station.present(presented);
      const seen: PresentedCertificate[] = [];
      const out = await ask(new PinnedAgent(spki(pair), 5_000, (c) => seen.push(c)), station.port);
      assert.deepEqual(out, { status: 200 }, `${what} for the remembered key was refused`);
      assert.equal(seen[0]?.certSha256, certificateFromPem(presented.cert).certSha256, `${what}: the certificate used was not reported`);
    }
    station.present(pair);
  });

  it("refuses another key before a byte of the request is sent, and says what was presented", async () => {
    const other = makeCertificate();
    station.present(other);
    const from = station.requests.length;
    try {
      const out = await ask(new PinnedAgent(spki(pair), 5_000, () => {}), station.port);
      await new Promise((r) => setTimeout(r, 100)); // a request sent anyway would have arrived by now
      assert.deepEqual(station.requests.slice(from), [], "a request, and its Authorization header, reached another key");
      assert.ok("err" in out, "a certificate for another key was used");
      assert.equal(presentedInstead(out.err)?.certSha256, certificateFromPem(other.cert).certSha256, "the refusal does not carry what was presented");
    } finally {
      station.present(pair);
    }
  });

  /** A listener that takes the TCP connection and never answers the handshake. */
  async function silent() {
    const held: net.Socket[] = [];
    let closed = 0;
    const server = net.createServer((socket) => {
      held.push(socket);
      socket.on("close", () => closed++);
      socket.on("error", () => {});
      socket.resume(); // read (and drop) the handshake, so a hang-up is seen
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    return {
      port: (server.address() as net.AddressInfo).port,
      held,
      closed: () => closed,
      stop: () => {
        for (const s of held) s.destroy();
        server.close();
      },
    };
  }

  it("closes a connection still in its handshake when the request is hung up on", async () => {
    const box = await silent();
    try {
      const agent = new PinnedAgent(spki(pair), 60_000, () => {});
      const req = https.request({ host: "127.0.0.1", port: box.port, path: "/", agent });
      req.on("error", () => {});
      req.end();
      await waitFor(() => box.held.length > 0);
      req.destroy();
      agent.abortHandshakes();
      assert.ok(await waitFor(() => box.closed() > 0), "the half-open connection outlived its request");
    } finally {
      box.stop();
    }
  });

  it("gives up on a handshake that is never answered, and closes it", async () => {
    const box = await silent();
    try {
      // Bounded here too, so an agent with no timeout fails this case instead of hanging it.
      const out = await Promise.race([
        ask(new PinnedAgent(spki(pair), 200, () => {}), box.port),
        new Promise<{ err: Error }>((r) => setTimeout(() => r({ err: new Error("still waiting after 3s") }), 3_000)),
      ]);
      assert.ok("err" in out && /no answer within 0.2s/.test(out.err.message), `the unanswered handshake was not given up on: ${"err" in out ? out.err.message : out.status}`);
      assert.ok(await waitFor(() => box.closed() > 0), "the unanswered connection was left open");
    } finally {
      box.stop();
    }
  });
});

/** Poll `ok` for up to a second. */
async function waitFor(ok: () => boolean): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    if (ok()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return ok();
}

describe("certificate checks off", () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

  /** Every .ts file under main/, tests included, as a path from the repo root. */
  function sources(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return sources(full);
      return e.name.endsWith(".ts") ? [path.relative(ROOT, full).split(path.sep).join("/")] : [];
    });
  }

  /**
   * Each place a file turns Node's certificate check off: `rejectUnauthorized`
   * given or assigned anything but `true` (a plain, quoted or computed name, or
   * `x["rejectUnauthorized"] = …`), and NODE_TLS_REJECT_UNAUTHORIZED set to
   * anything at all, which turns it off for the whole process. Read from the
   * syntax tree, so a comment or a string naming either is not a place.
   */
  function checksOff(file: string): string[] {
    const src = ts.createSourceFile(file, fs.readFileSync(path.join(ROOT, file), "utf8"), ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const literal = (n: ts.Node) => (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) ? n.text : "");
    const named = (n: ts.Node): string =>
      ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)
        ? n.text
        : ts.isComputedPropertyName(n)
          ? literal(n.expression)
          : ts.isPropertyAccessExpression(n)
            ? n.name.text
            : ts.isElementAccessExpression(n)
              ? literal(n.argumentExpression)
              : "";
    const off = (v: ts.Expression) => v.kind !== ts.SyntaxKind.TrueKeyword;
    const assigns = (n: ts.BinaryExpression) => n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
    const visit = (n: ts.Node): void => {
      if (ts.isPropertyAssignment(n) && named(n.name) === "rejectUnauthorized" && off(n.initializer)) found.push(file);
      if (ts.isShorthandPropertyAssignment(n) && n.name.text === "rejectUnauthorized") found.push(file);
      if (ts.isBinaryExpression(n) && assigns(n) && named(n.left) === "rejectUnauthorized" && off(n.right)) found.push(file);
      if (ts.isPropertyAssignment(n) && named(n.name) === "NODE_TLS_REJECT_UNAUTHORIZED") found.push(file);
      if (ts.isBinaryExpression(n) && assigns(n) && named(n.left) === "NODE_TLS_REJECT_UNAUTHORIZED") found.push(file);
      ts.forEachChild(n, visit);
    };
    visit(src);
    return found;
  }

  it("are turned off in one place in main/: the handshake that only reads a certificate", () => {
    // Sorted, one entry per place. A new entry is a request that can reach a
    // server nothing has checked: it needs the reason tls-certificate.ts gives,
    // and a CodeQL dismissal saying so.
    assert.deepEqual(sources(path.join(ROOT, "main")).flatMap(checksOff).sort(), [
      "main/providers/wireless/tls-certificate.ts",
    ]);
  });
});
