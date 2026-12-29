// The real server.ts and its first Planning Center refresh: which comes first, the
// refresh or the screens, and that neither one that fails nor one that never ends
// stops a start, or a stop. stage-controller.first-refresh.test.ts has the retry, and
// stage-controller.saved-roster.test.ts when the saved names may be shown.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { bootServer } from "./fixtures/boot-server.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const preload = (name: string): string => path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", name);
const dir = tempDataDir("stage-first-refresh-boot-");
const write = (file: string, v: unknown): void => writeFileSync(path.join(dir, file), typeof v === "string" ? v : JSON.stringify(v));
write(
  "settings.json",
  {
    serviceTypeId: "100",
    serviceTypeName: "Sunday",
    planMode: "manual",
    planId: "200",
    integrationConfigs: { "planning-center": { appId: "app-id-for-test" } },
    integrationEnabled: { "planning-center": true },
    outputs: [{ id: "display-1", name: "Wall", viewId: "display-1" }],
  },
);
write("views.json", [{ id: "display-1", name: "Wall", kind: "slots", surface: "display", createdAt: "", boardId: "b-1" }]);
write("slots.json", {
  version: 4,
  boards: { "b-1": { name: "Wall", columnWidthIn: null, createdAt: "" } },
  defaults: { "b-1": { "100": [{ id: "s-1", channel: "01", order: 0, link: { kind: "pco", matchBy: "position", positions: [{ name: "Vocals" }] } }] } },
  overrides: {},
});
const SAVED = {
  serviceTypeId: "100",
  planId: "200",
  // Tomorrow's plan, whatever the zone.
  sortDate: new Date(Date.now() + 86_400_000).toISOString(),
  appId: "app-id-for-test",
  readAt: "2026-01-04T12:00:00.000Z",
  members: [{ id: "1", name: "A. Person", personId: null, photoUrl: null, teamPositionName: "Vocals", teamName: "Band", status: "C", notes: null }],
  prep: [],
  people: [],
};
const { secretsStore } = await import("./secrets.js");
await secretsStore.setSecrets("planning-center", { secret: "secret-for-test" });

/** Whether the screens were served before the first refresh was over, from what a start
 *  with Planning Center down printed. */
function servedFirst(output: string): boolean {
  const [refreshed, listening] = [output.indexOf("the first Planning Center refresh failed"), output.indexOf("[remote-server] listening on")];
  assert.ok(refreshed >= 0 && listening >= 0, output.slice(-3000));
  return listening < refreshed;
}

for (const [what, saved, says] of [
  ["no names saved", null, /./],
  ["a saved field of the wrong kind", { ...SAVED, members: [{ ...SAVED.members[0], name: 5 }] }, /^\[last-roster\] last-roster\.json is not as this server writes it/m],
  ["a half-written file", JSON.stringify(SAVED).slice(0, 200), /^\[data-store\] last-roster\.json could not be parsed/m],
] as const) {
  it(`a start with ${what} reads Planning Center, down here, then listens and goes on asking`, { timeout: 300_000 }, async () => {
    if (saved) write("last-roster.json", saved);
    const booted = await bootServer(dir, 120_000, undefined, { preload: preload("pco-down.ts") });
    assert.equal(booted.ended, "listening", `did not start:\n${booted.output.slice(-3000)}`);
    assert.equal(servedFirst(booted.output), false, booted.output.slice(-3000));
    assert.match(booted.output, says);
    const said = booted.output.split("\n").filter((l) => l.startsWith("[stage-controller] the first Planning Center refresh failed; trying again every minute"));
    assert.equal(said.length, 1, booted.output.slice(-3000));
  });
}

it("a start with saved names serves them while Planning Center never answers, takes no restore, and stops when told", { timeout: 300_000 }, async () => {
  write("last-roster.json", SAVED);
  const booted = await bootServer(dir, 30_000, undefined, {
    preload: preload("pco-hang.ts"),
    whileUp: async (port) => {
      const url = (p: string): string => `http://127.0.0.1:${port}${p}`;
      const get = async (p: string) => (await fetch(url(p))).json() as Promise<any>;
      assert.equal((await get("/api/state")).slotsByView["display-1"][0].displayName, "A. Person");

      const bundle = await get("/api/config/export");
      assert.doesNotMatch(JSON.stringify(bundle), /last-roster|A\. Person/, "a backup carries the names");
      const restore = await fetch(url("/api/config/import"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bundle, override: true }),
      });
      assert.equal(restore.status, 409);
      assert.match(((await restore.json()) as { error: string }).error, /still reading Planning Center; nothing was changed\. Try the restore again in a minute/);

      const { pid } = await get("/api/version");
      process.kill(pid, "SIGTERM");
      const until = Date.now() + 20_000;
      const up = (): boolean => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      };
      while (up()) {
        assert.ok(Date.now() < until, "still running 20 s after it was told to stop");
        await sleep(50);
      }
    },
  });
  assert.equal(booted.ended, "listening", booted.output.slice(-3000));
  assert.match(booted.output, /shutdown complete/);
  assert.match(readFileSync(path.join(dir, "last-roster.json"), "utf8"), /A\. Person/, "the start's own account read as a change of account");
  assert.equal(booted.output.split("\n").filter((l) => l === "[live-poller] start").length, 1, "the live state was not read at once");
  assert.doesNotMatch(booted.output, /\[server\] ready/, "what waits for the first refresh started before it, or after the stop");
});
