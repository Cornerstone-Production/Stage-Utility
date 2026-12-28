// Test connection sends the key the live connection sends.
//
// configure() trimmed the API key and test() sent it as saved, so a key pasted
// with a trailing newline made Test fail ("Invalid character in header content")
// while the live connection worked. Nothing trims on save, so the saved value can
// carry any of it.
//
// Driven against a raw TCP peer that records the Authorization line exactly as it
// arrives: node's own HTTP server trims a header value before a handler sees it,
// which hides a trailing space from the very comparison this file makes.

import assert from "node:assert/strict";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { describe, it, type TestContext } from "node:test";

import { ProdComService } from "./prodcom-service.js";
import { eventually } from "./fixtures/prodcom-stub.js";
import { captureConsole } from "./fixtures/capture-console.js";

class TestProdCom extends ProdComService {
  protected override get requestTimeoutMs(): number {
    return 200;
  }
}

type Seen = { path: string; auth: string | null };

/** A peer that records every request's path and raw Authorization value, and answers none. */
async function silentPeer(t: TestContext): Promise<{ port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => {});
    sock.on("data", (d) => {
      const text = d.toString("latin1");
      const auth = /^authorization: ([^\r\n]*)\r?$/im.exec(text);
      seen.push({ path: text.split(" ")[1] ?? "", auth: auth ? auth[1] : null });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  return { port: (server.address() as AddressInfo).port, seen };
}

const KEYS: [label: string, key: string, wire: string | null][] = [
  ["a plain key", "abc123", "Bearer abc123"],
  ["a trailing newline", "abc123\n", "Bearer abc123"],
  ["a trailing space", "abc123 ", "Bearer abc123"],
  ["a leading space", " abc123", "Bearer abc123"],
  ["tab, CR and LF around it", "\tabc123\r\n", "Bearer abc123"],
  ["only whitespace", " \t\r\n ", null],
];

describe("ProdCom Test connection sends the key the live connection sends", () => {
  for (const [label, key, wire] of KEYS) {
    it(`${label}`, { timeout: 8000 }, async (t) => {
      captureConsole(t, "log", "warn", "debug");
      const { port, seen } = await silentPeer(t);

      const tested = await new TestProdCom().test("127.0.0.1", port, key);
      const testReqs = seen.filter((s) => s.path === "/api/v1/status");
      assert.equal(testReqs.length, 1, `Test sent no request (it said: ${tested.message})`);
      assert.doesNotMatch(tested.message ?? "", /Invalid character in header/);

      seen.length = 0;
      const live = new TestProdCom();
      t.after(() => live.stop());
      live.configure("127.0.0.1", port, key);
      live.start();
      await eventually(() => seen.length >= 1, "the live connection never dialled", 3000);

      assert.equal(testReqs[0]!.auth, wire, "what Test sent");
      for (const s of seen) assert.equal(s.auth, testReqs[0]!.auth, `${s.path}: the live connection sent a different Authorization than Test`);
    });
  }

  it("a bad key never reaches the Test message", { timeout: 8000 }, async (t) => {
    captureConsole(t, "log", "warn", "debug");
    const { port } = await silentPeer(t);
    const r = await new TestProdCom().test("127.0.0.1", port, "abc123\nsecret-tail");
    assert.doesNotMatch(r.message ?? "", /abc123|secret-tail/);
  });
});
