// GET /api/propresenter/thumbnail driven through the real handler, against a
// stub ProPresenter on an ephemeral port. Only the target is faked: the
// presentation identifier comes off ProPresenter's wire, so this stands in for
// one carrying path or query syntax and reads back the path the stub was asked.

import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import * as http from "node:http";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

// proxy-routes pulls in the stage controller, which resolves the data directory
// at import. Point it somewhere disposable BEFORE that happens.
tempDataDir("propresenter-thumbnail-route-");

const { proxyRoutes } = await import("./proxy-routes.js");
const { callRoute } = await import("./route-harness.js");
const { propresenterManager } = await import("../propresenter-service.js");

let server: http.Server;
let port = 0;
let seen: string[] = [];

before(async () => {
  server = http.createServer((req, res) => {
    seen.push(req.url ?? "");
    res.writeHead(200, { "Content-Type": "image/jpeg" });
    res.end("jpeg");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});

after(async () => {
  mock.restoreAll();
  await new Promise<void>((r) => server.close(() => r()));
});

describe("the ProPresenter thumbnail proxy", () => {
  it("puts the presentation identifier into the upstream path encoded", async () => {
    // GUARD. Interpolated raw, a `/` or `?` in the identifier asks ProPresenter
    // for a different resource than the presentation on screen.
    seen = [];
    mock.method(propresenterManager, "getThumbnailTarget", () => ({
      host: "127.0.0.1",
      port,
      uuid: "a/b?c",
      index: 2,
    }));
    const out = await callRoute(proxyRoutes, "/api/propresenter/thumbnail?k=encode-case");
    assert.equal(out.status, 200);
    assert.equal(seen.length, 1);
    assert.match(
      seen[0],
      /^\/v1\/presentation\/a%2Fb%3Fc\/thumbnail\/2\?quality=/,
      "the presentation identifier went into the upstream path unencoded",
    );
  });
});
