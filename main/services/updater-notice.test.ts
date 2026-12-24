// The "Updated to" notice names only an update that happened.
//
// applyUpdate records what it is installing as the run starts, because after the
// restart the status describes the next release, not this one. A run that failed
// or stalled left that record behind, and the next page load opened "Updated to
// v1.10.0-beta.31 / From 1.10.0-beta.30" over a server still on the old version,
// until somebody dismissed it.
//
// Drives the REAL updater: its applyUpdate, its launch, its 1 s poller and the
// notices store in a temp data dir. The "script" is a real detached bash that
// writes the result file the way the update scripts do.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, beforeEach, describe, it, type TestContext } from "node:test";

import { captureConsole } from "./fixtures/capture-console.js";
import { killIfStillOurs, ownProcess, type OwnedProcess } from "./fixtures/own-process.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { until } from "./fixtures/within.js";

const TMP = tempDataDir("stage-update-notice-", { home: true });

const { Updater } = await import("./updater.js");
const { parseReleases } = await import("./update/release-check.js");
const { updateNoticesStore, UPDATE_NOTICES_DEFAULT } = await import("./update-notices-store.js");
const { platformAsset } = await import("./update/package-availability.js");

/** This machine's archive in a release, so a packaged install has something to install. */
const asset = (tag: string) => {
  const a = platformAsset(tag.replace(/^v/, ""), process.platform, process.arch);
  return a ? [{ name: a }] : [];
};
const RELEASES = parseReleases(
  ["v1.10.0-beta.31", "v1.10.0-beta.30"].map((tag, i) => ({ tag_name: tag, name: tag, draft: false, published_at: `2026-08-1${3 - i}T00:00:00Z`, assets: asset(tag) })),
);

async function noRepoGit(args: string[]): Promise<string> {
  if (args[0] === "rev-parse" && args[1] === "--show-toplevel") throw new Error("not a git repository");
  throw new Error(`unexpected git call: ${args.join(" ")}`);
}

/** The result line the scripts write, by bash. */
const result = (ok: boolean) =>
  `printf '{"ok":${ok},"finishedAt":"%s","log":"[update] done"}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$STAGE_UPDATE_RESULT"`;
/** The marker a deferred restart leaves, so a good run ends idle here instead of waiting to be killed. */
const deferred = `date > "$STAGE_UPDATE_RESTART_PENDING"`;

const started: OwnedProcess[] = [];
after(() => {
  for (const owned of started) killIfStillOurs(owned);
});

/** An updater whose script runs `body` in bash, under the options launch() passes.
 *  `lagMs` holds the server after the spawn, before it follows the script, as a busy
 *  event loop can: the script may write its result before the server looks. */
function updaterRunning(body: string, lagMs = 0) {
  return new Updater({
    git: noRepoGit,
    fetchReleases: async () => RELEASES,
    version: () => "1.10.0-beta.30",
    stallMs: 40,
    hardStallMs: 60_000,
    spawn: ((_cmd: string, _args: string[], opts: Parameters<typeof spawn>[2]) => {
      const child = spawn("bash", ["-c", `${body}; sleep 30`], opts);
      started.push(ownProcess(child.pid as number, { group: true }));
      for (const end = Date.now() + lagMs; Date.now() < end; ) {
        /* the server busy elsewhere */
      }
      return child;
    }) as never,
  });
}

const notice = async () => (await updateNoticesStore.load()).justUpdated;

describe("the notice of an update", () => {
  let savedKind: string | undefined;
  before(() => {
    savedKind = process.env.STAGE_UTILITY_INSTALL_KIND;
    process.env.STAGE_UTILITY_INSTALL_KIND = "tarball";
  });
  after(() => {
    if (savedKind === undefined) delete process.env.STAGE_UTILITY_INSTALL_KIND;
    else process.env.STAGE_UTILITY_INSTALL_KIND = savedKind;
  });
  beforeEach(async () => {
    await updateNoticesStore.save(UPDATE_NOTICES_DEFAULT);
    for (const f of ["update-track", "update-result.json", "update-progress.json", "update-restart-pending", "update-script.json"]) fs.rmSync(path.join(TMP, f), { force: true });
  });

  async function apply(t: TestContext, body: string, lagMs = 0) {
    captureConsole(t, "log", "warn");
    const u = updaterRunning(body, lagMs);
    await u.checkForUpdate();
    await u.applyUpdate();
    assert.equal((await notice())?.version, "v1.10.0-beta.31", "recorded as the run starts");
    return u;
  }

  it("stays for a run that installed", async (t: TestContext) => {
    const u = await apply(t, `${deferred}; ${result(true)}`);
    await until(() => u.getStatus().phase === "idle", "the run to finish", 15_000);
    assert.equal((await notice())?.version, "v1.10.0-beta.31");
  });

  // A result written before the server follows the script is still that run's: a
  // run that installed never reads as stalled or failed for being quick.
  it("stays for a run that installed and reported before the server followed it", async (t: TestContext) => {
    const u = await apply(t, `${deferred}; ${result(true)}`, 300);
    await until(() => u.getStatus().phase === "idle", "the run to finish", 15_000);
    assert.equal(u.getStatus().lastResult?.ok, true, `a run that installed read as ${JSON.stringify(u.getStatus().lastResult)}`);
    assert.equal((await notice())?.version, "v1.10.0-beta.31");
  });

  it("is taken back when the run fails", async (t: TestContext) => {
    const u = await apply(t, result(false));
    await until(() => u.getStatus().phase === "idle", "the failure to be read", 15_000);
    await until(async () => (await notice()) === null, "the notice of a failed update to be taken back", 5_000);
  });

  it("is not recorded for an apply that never started its script", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const u = new Updater({
      git: noRepoGit,
      fetchReleases: async () => RELEASES,
      version: () => "1.10.0-beta.30",
      spawn: (() => {
        throw new Error("spawn EACCES");
      }) as never,
    });
    await u.checkForUpdate();
    await assert.rejects(u.applyUpdate(), /EACCES/);
    assert.equal(await notice(), null, "nothing was installed, so nothing is announced");
  });

  it("an earlier update's notice, not yet dismissed, outlives a track switch that fails", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const earlier = { version: "v1.10.0-beta.30", fromVersion: "1.10.0-beta.29", notes: [], lines: [], intro: null, at: "2026-08-12T00:00:00.000Z" };
    await updateNoticesStore.save({ ...UPDATE_NOTICES_DEFAULT, justUpdated: earlier });
    const u = updaterRunning(result(false));
    await u.checkForUpdate();
    await u.switchTrack("main");
    await until(() => u.getStatus().phase === "idle" && u.getStatus().lastResult?.ok === false, "the failed switch to be read", 15_000);
    await new Promise((r) => setTimeout(r, 200)); // a take-back is queued behind the verdict
    assert.deepEqual(await notice(), earlier);
  });

  it("is taken back when the run stalls, and put back when it finishes after all", async (t: TestContext) => {
    const go = path.join(TMP, `finish-${Date.now()}`);
    const u = await apply(t, `while [ ! -e "${go}" ]; do sleep 0.05; done; ${deferred}; ${result(true)}`);
    await until(() => fs.existsSync(path.join(TMP, "update-result.json")) && u.getStatus().phase === "idle", "the stall mark", 15_000);
    await until(async () => (await notice()) === null, "the notice of a stalled update to be taken back", 5_000);
    fs.writeFileSync(go, "");
    await until(async () => (await notice())?.version === "v1.10.0-beta.31", "the notice to come back once the run finished", 15_000);
  });
});
