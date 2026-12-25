// The [clock] line as it leaves the page, through the real page clock and api.ts.

import assert from "node:assert/strict";
import { test } from "node:test";

test("a correction names its reading, transport and visibility, and the browser", async (t) => {
  await import("./api.js"); // names the transport
  const { serverClock } = await import("./server-clock.js");
  const posted: unknown[] = [];
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    posted.push(path, JSON.parse(String(init.body)));
    return Response.json({ ok: true });
  });
  Object.defineProperty(globalThis, "document", { value: { visibilityState: "hidden" }, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, "document"));
  t.mock.method(navigator, "userAgent", () => "Panel/1.0", { getter: true });
  t.mock.method(Date, "now", () => 1_000_000);

  serverClock.observe(1_000_000 - 60_100, 200);

  assert.deepEqual(posted, ["/api/log/client", {
    tag: "clock",
    message:
      "this browser's clock is 1m fast — showing server time instead " +
      "(0.2s round trip, 60.1s old here, the first; own stream, hidden) Panel/1.0",
  }]);
});
