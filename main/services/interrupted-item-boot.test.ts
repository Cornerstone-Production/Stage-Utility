// A real server.ts, stopped with an item on air and started after Planning Center moved on.
//
// The recorders and the close at start are tested in interrupted-item.test.ts. What only a
// real start can show is server.ts's own part: the close runs before the live poller starts
// (after it, the first tick read the record with its last item still open), and a stop saves
// the record, with the last moment the item was seen live.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { bootServer } from "./fixtures/boot-server.js";
import type { PcoLiveFile } from "./fixtures/pco-live-file.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import type { ServiceTimeline } from "../types/stage.js";

const dir = tempDataDir("stage-interrupted-boot-");
const PCO = path.join(dir, "..", `${path.basename(dir)}-pco.json`);
const preload = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "pco-live-file.ts");

writeFileSync(
  path.join(dir, "settings.json"),
  JSON.stringify({
    timezone: "UTC",
    serviceTypeId: "100",
    serviceTypeName: "Sunday",
    planMode: "manual",
    planId: "200",
    integrationConfigs: { "planning-center": { appId: "app-id-for-test" } },
    integrationEnabled: { "planning-center": true },
  }),
);
const { secretsStore } = await import("./secrets.js");
await secretsStore.setSecrets("planning-center", { secret: "secret-for-test" });

const serviceAt = new Date(Date.now() - 60_000).toISOString();
const live = (on: string, since: string): void => {
  const file: PcoLiveFile = { serviceAt, items: ["Welcome", "Songs", "Message"].map((title, i) => ({ id: `${i + 1}`, title })), on, since };
  writeFileSync(PCO, JSON.stringify(file));
};

/** Start the server, wait for `there` in the record being written, then stop it as a service manager does. */
async function runUntil(there: (tl: ServiceTimeline) => boolean): Promise<{ tl: ServiceTimeline; stoppedAt: number; output: string }> {
  let tl: ServiceTimeline | null = null;
  let stoppedAt = 0;
  const booted = await bootServer(dir, 60_000, undefined, {
    preload,
    env: { PCO_LIVE_FILE: PCO },
    whileUp: async (port) => {
      const get = async (p: string) => (await fetch(`http://127.0.0.1:${port}${p}`)).json() as Promise<any>;
      const until = Date.now() + 30_000;
      for (;;) {
        tl = await get("/api/service-timeline/current");
        if (tl && there(tl)) break;
        assert.ok(Date.now() < until, `never recorded: ${JSON.stringify(tl)}`);
        await sleep(100);
      }
      await sleep(1_500); // a few ticks more, none of them on disk yet but for the stop's save
      const { pid } = await get("/api/version");
      stoppedAt = Date.now();
      process.kill(pid, "SIGTERM");
      const gone = Date.now() + 20_000;
      for (;;) {
        try {
          process.kill(pid, 0);
        } catch {
          return;
        }
        assert.ok(Date.now() < gone, "still running 20 s after it was told to stop");
        await sleep(50);
      }
    },
  });
  assert.equal(booted.ended, "listening", booted.output.slice(-3000));
  return { tl: tl!, stoppedAt, output: booted.output };
}

it("an item that changed while the server was down ends when the next one started", { timeout: 200_000 }, async () => {
  live("2", new Date(Date.now() - 5_000).toISOString());
  const first = await runUntil((tl) => tl.items.length === 1);
  const onDisk = JSON.parse(readFileSync(path.join(dir, "service-timeline", `${first.tl.serviceKey.replaceAll(":", "-")}.json`), "utf8")) as ServiceTimeline;
  const seen = Date.parse(onDisk.lastSeenLiveAt ?? "");
  assert.ok(first.stoppedAt - seen < 3_000, `the stop did not save when the item was last seen: ${onDisk.lastSeenLiveAt}, stopped ${new Date(first.stoppedAt).toISOString()}`);

  const movedAt = new Date().toISOString();
  live("3", movedAt);
  await sleep(1_000);
  const { tl, output } = await runUntil((t) => t.items.some((i) => i.itemId === "3"));

  assert.deepEqual(
    tl.items.map((i) => [i.title, i.endedAt]),
    [["Songs", movedAt], ["Message", null]],
  );
  assert.match(output, /^\[service-recorder\] service-timeline-recorder: "Songs" went off air while this server was not recording, so it ended at /m);
  const [closed, polling] = [output.indexOf("[reconcile] closed "), output.indexOf("[live-poller] start")];
  assert.ok(closed >= 0 && closed < polling, "the live poller started before the records left open were closed");
});
