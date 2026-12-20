// A server started again after a stop, in the same process: what the updater's
// in-process restart and any test that restarts it do. The event transport's
// broadcast listener was registered in start(), so the second start added a
// second one and every frame went to every stream twice.

import assert from "node:assert/strict";
import * as http from "node:http";
import { test } from "node:test";

import { tcpPort } from "./fixtures/free-port.js";
import { createSseReader } from "./sse-reader.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { until } from "./fixtures/within.js";

tempDataDir("stage-restart-", { home: true });
const port = await tcpPort();
process.env.STAGE_UTILITY_PORT = String(port);
process.env.STAGE_UTILITY_FRIENDLY_PORT = "0";

const { RemoteServer } = await import("./remote-server.js");
const { broadcast } = await import("./broadcaster.js");

test("after a stop and a start, a broadcast reaches a stream once", async () => {
  const server = new RemoteServer();
  await server.start();
  await server.stop();
  await server.start();
  const events: string[] = [];
  const reader = createSseReader();
  let ready!: () => void;
  const connected = new Promise<void>((resolve) => (ready = resolve));
  const req = http.get({ host: "127.0.0.1", port, path: "/api/events" }, (res) => {
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      for (const e of reader.push(chunk)) {
        if (e.event) events.push(e.event);
        if (e.event === "servicecue:lists") ready();
      }
    });
  });
  req.on("error", () => {});
  try {
    await connected;
    broadcast("restart:probe", { n: 1 });
    broadcast("restart:end", { n: 2 });
    await until(() => events.includes("restart:end"), "the stream never got the broadcast");
    assert.equal(events.filter((e) => e === "restart:probe").length, 1);
  } finally {
    req.destroy();
    await server.stop();
  }
});
