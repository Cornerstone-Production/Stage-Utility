// The real server.ts goes on asking after a first Planning Center refresh that
// failed (stage-controller.first-refresh.test.ts has the retry itself): what this
// holds is that the start asks through firstRefresh, and listens either way.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import { bootServer } from "./fixtures/boot-server.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const PRELOAD = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "pco-down.ts");
const dir = tempDataDir("stage-first-refresh-boot-");
writeFileSync(
  path.join(dir, "settings.json"),
  JSON.stringify({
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

it("a start with Planning Center down listens, and says it will go on asking", { timeout: 300_000 }, async () => {
  const booted = await bootServer(dir, 120_000, undefined, { preload: PRELOAD });
  assert.equal(booted.ended, "listening", `did not start:\n${booted.output.slice(-3000)}`);
  const said = booted.output.split("\n").filter((l) => l.startsWith("[stage-controller] the first Planning Center refresh failed; trying again every minute"));
  assert.equal(said.length, 1, booted.output.slice(-3000));
});
