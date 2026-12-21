// Every request to ProdCom is bounded: in time and in size.
//
// Driven against raw local servers rather than fixtures/prodcom-stub.ts, because
// the peers here misbehave in ways the stub does not model: a connection reset
// mid-answer. Each case carries its own test timeout,
// because the bug it pins is a request that never settles.

import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, type TestContext } from "node:test";

import { ProdComService } from "./prodcom-service.js";

class TestProdCom extends ProdComService {
  protected override get requestTimeoutMs(): number {
    return 200;
  }
}

async function peer(t: TestContext, handle: http.RequestListener): Promise<number> {
  const server = http.createServer(handle);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

describe("requests to ProdCom are bounded", () => {
  it("Test connection answers when the connection resets mid-answer", { timeout: 5000 }, async (t) => {
    const port = await peer(t, (_req, res) => {
      res.writeHead(200, { "Content-Length": "100" });
      res.write('{"data":');
      setTimeout(() => res.socket?.destroy(), 20);
    });
    const result = await new TestProdCom().test("127.0.0.1", port, null);
    assert.equal(result.ok, false, "a reset mid-answer read as a working connection");
  });
});
