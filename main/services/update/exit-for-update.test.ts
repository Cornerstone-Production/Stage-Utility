// Who may ask this server to stop for an update (exit-for-update.ts), through a
// real HTTP server on real sockets: the kernel decides each request's remote
// address, so loopback over IPv4, IPv6 and IPv4-mapped, and this machine's own
// LAN address, are what a deployed server sees. Every refusal, the accepted
// case, and the token's single use are one table, run in order against one
// ticket, so a refusal that spent the token shows as the accepted case failing.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import { describe, it, type TestContext } from "node:test";

import { answerExitForUpdate, EXIT_TOKEN_HEADER, ExitTicket } from "./exit-for-update.js";

/** The first IPv4 address of this machine that is not loopback, or null (a CI box with none). */
function lanAddress(): string | null {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  }
  return null;
}

interface World {
  runInProgress: boolean;
  lock: { active: boolean; reasons: string[] };
}

/** A server on every interface whose one route answers through answerExitForUpdate. */
async function serve(t: TestContext, ticket: ExitTicket, world: World): Promise<number> {
  const server = http.createServer((req, res) => {
    const answer = answerExitForUpdate({ req, runInProgress: world.runInProgress, lock: world.lock, ticket });
    res.writeHead(answer.ok ? 200 : answer.status, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.ok ? { exiting: true } : { error: answer.reason, from: req.socket.remoteAddress }));
  });
  await new Promise<void>((resolve) => server.listen(0, "::", resolve));
  t.after(() => server.close());
  return (server.address() as AddressInfo).port;
}

function post(host: string, port: number, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method: "POST", path: "/api/update/exit-for-update", headers }, (res) => {
      let body = "";
      res.on("data", (c: Buffer) => (body += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("POST /api/update/exit-for-update: who may ask the server to stop", () => {
  it("refuses every request it should, accepts the one it should, once", async (t) => {
    const ticket = new ExitTicket();
    const token = ticket.issue();
    const world: World = { runInProgress: true, lock: { active: false, reasons: [] } };
    const port = await serve(t, ticket, world);
    const lan = lanAddress();
    const withToken = { [EXIT_TOKEN_HEADER]: token };
    // A header can say anything; only the socket says where a request came from.
    const spoofs: Record<string, string>[] = [
      { "x-forwarded-for": "127.0.0.1" },
      { forwarded: "for=127.0.0.1" },
      { "x-real-ip": "127.0.0.1" },
      { host: `127.0.0.1:${port}` },
      { origin: `http://127.0.0.1:${port}` },
      { "sec-fetch-site": "same-origin" },
    ];
    type Row = [label: string, run: () => Promise<{ status: number; body: string }>, want: number, says: RegExp, before?: () => void];
    const rows: Row[] = [
      ...(lan === null
        ? []
        : [
            ["this machine's LAN address, with the token", () => post(lan, port, withToken), 403, /did not come from this machine/] as Row,
            ...spoofs.map((h): Row => [`the LAN address claiming loopback in ${Object.keys(h)[0]}`, () => post(lan, port, { ...withToken, ...h }), 403, /did not come from this machine/]),
          ]),
      ["loopback, no update running", () => post("127.0.0.1", port, withToken), 409, /no update is running/, () => (world.runInProgress = false)],
      ["loopback, no token", () => post("127.0.0.1", port, {}), 403, /token is missing/, () => (world.runInProgress = true)],
      ["loopback, a token of another length", () => post("127.0.0.1", port, { [EXIT_TOKEN_HEADER]: "FAKE-TOKEN-1" }), 403, /token is missing, not this update's/],
      ["loopback, a token of the same length that is not it", () => post("::1", port, { [EXIT_TOKEN_HEADER]: "0".repeat(token.length) }), 403, /not this update's/],
      ["loopback, the token, while a restart is held", () => post("127.0.0.1", port, withToken), 409, /a restart is held \(A PCO service is live\)/, () => (world.lock = { active: true, reasons: ["A PCO service is live"] })],
      // IPv4 to a dual-stack server: the socket says ::ffff:127.0.0.1.
      ["IPv4-mapped loopback, the token", () => post("127.0.0.1", port, withToken), 200, /"exiting":true/, () => (world.lock = { active: false, reasons: [] })],
      ["IPv6 loopback, the same token again", () => post("::1", port, withToken), 403, /already used/],
    ];
    const got: string[] = [];
    for (const [label, run, , , before] of rows) {
      before?.();
      const r = await run();
      got.push(`${label}: ${r.status} ${r.body}`);
    }
    // One line per row, so a failure names the row that went wrong.
    const wanted = rows.map(([label, , want, says], i) => (got[i]!.startsWith(`${label}: ${want} `) && says.test(got[i]!) ? got[i]! : `${label}: wanted ${want} ${String(says)}`));
    assert.deepEqual(got, wanted);
    if (lan === null) t.diagnostic("no LAN address on this machine: the non-loopback rows did not run");
  });

  it("decides loopback by IPv4, IPv6 and IPv4-mapped alike", async (t) => {
    for (const [listen, host, from] of [
      ["127.0.0.1", "127.0.0.1", "127.0.0.1"],
      ["::", "::1", "::1"],
      ["::", "127.0.0.1", "::ffff:127.0.0.1"],
    ] as const) {
      const ticket = new ExitTicket();
      const token = ticket.issue();
      let seen = "";
      const server = http.createServer((req, res) => {
        seen = req.socket.remoteAddress ?? "";
        const a = answerExitForUpdate({ req, runInProgress: true, lock: { active: false, reasons: [] }, ticket });
        res.writeHead(a.ok ? 200 : a.status).end();
      });
      await new Promise<void>((resolve) => server.listen(0, listen, resolve));
      t.after(() => server.close());
      const r = await post(host, (server.address() as AddressInfo).port, { [EXIT_TOKEN_HEADER]: token });
      assert.equal(seen, from);
      assert.equal(r.status, 200, `a request from ${from} was refused`);
    }
  });

  it("compares the token in constant time", (t) => {
    const spy = t.mock.method(crypto, "timingSafeEqual");
    const ticket = new ExitTicket();
    const token = ticket.issue();
    assert.equal(token.length, 64, "32 random bytes, as hex");
    assert.equal(ticket.matches("FAKE-TOKEN-1"), false);
    assert.equal(ticket.matches(token), true);
    assert.equal(spy.mock.callCount(), 2, "every comparison goes through timingSafeEqual");
  });
});
