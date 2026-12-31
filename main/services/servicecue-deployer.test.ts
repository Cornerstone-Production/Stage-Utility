// When the server updates the public page, and what it does when that goes wrong, against a fake
// Cloudflare that is a real HTTP server and a bundle folder written to disk. The wire protocol is
// held in servicecue-cloudflare.test.ts; this holds the decisions.

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it, type TestContext } from "node:test";
import * as fs from "node:fs";

import { recordConsole } from "./fixtures/console-record.js";
import { sleep } from "./fixtures/publisher-harness.js";
import { within } from "./fixtures/within.js";
import { ACCOUNT_ID, API_TOKEN, FakeCloudflare, failure } from "./fixtures/fake-cloudflare.js";
import { BUILD_A, BUILD_B, writeBundle, type WrittenBundle } from "./fixtures/deploy-bundle.js";
import { cloudflareOrigin } from "./servicecue-cloudflare.js";
import { backoffMs } from "./timers.js";
import { DEFAULT_DEPLOY_TIMINGS, ServiceCueDeployer, isOlderVersion, type DeployTimings } from "./servicecue-deployer.js";
import type { DeployCredentials } from "./servicecue-deploy-store.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

// A real data directory is never resolved by a test: see app-paths.ts.
tempDataDir("servicecue-deployer-");

let fake: FakeCloudflare;
let bundle: WrittenBundle;

before(async () => {
  fake = await FakeCloudflare.start();
});
after(() => fake.close());

const CREDS: DeployCredentials = { accountId: ACCOUNT_ID, token: API_TOKEN };
const FAST: Partial<DeployTimings> = { backoffMinMs: 30, backoffMaxMs: 60, liveRecheckMs: 15, justDeployedMs: 120_000 };

interface World {
  creds: DeployCredentials | null;
  /** Is a service under way, as service-activity.ts serviceActivity() says? */
  live: boolean;
  /** When the service window open now closes, as serviceWindow.activeUntil() says. */
  windowCloses: number | null;
  /** Have the service times been read since the server started? */
  known: boolean;
  version: string;
  /** What an update has put on disk, when that is no longer what runs. */
  installed?: string;
}
let world: World;

/** What service-activity.ts answers, for a service under way or not. */
const LIVE_REASONS = ["A PCO service is live", "SPL is recording"];
const activityOf = (live: boolean) => (live ? { active: true, reasons: LIVE_REASONS } : { active: false, reasons: [] });

/** Until `check` holds, bounded on the real clock; the poll stops when the wait does. */
async function until(check: () => boolean, what: string): Promise<void> {
  let waiting = true;
  try {
    await within(
      (async () => {
        while (waiting && !check()) await new Promise((r) => setImmediate(r));
      })(),
      what,
    );
  } finally {
    waiting = false;
  }
}
const reaches = (d: ServiceCueDeployer, state: string) => until(() => d.status().state === state, `the state ${state}`);

const deployers: ServiceCueDeployer[] = [];
function makeDeployer(timings: Partial<DeployTimings> = FAST): ServiceCueDeployer {
  const d = new ServiceCueDeployer({
    bundleDir: bundle.dir,
    version: () => world.version,
    installedVersion: () => world.installed ?? world.version,
    serviceActivity: () => activityOf(world.live),
    windowCloses: () => world.windowCloses,
    unknownHolds: () => !world.known,
    credentials: async () => world.creds,
    apiOrigin: cloudflareOrigin(fake.origin),
    timings,
  });
  deployers.push(d);
  return d;
}

beforeEach(() => {
  fake.reset();
  bundle = writeBundle();
  world = { creds: CREDS, live: false, windowCloses: null, known: true, version: "1.28.0" };
});
afterEach(() => {
  for (const d of deployers.splice(0)) d.stop();
  bundle.remove();
});

const puts = () => fake.puts.length;
const apiCalls = () => fake.requests.length;

describe("when a page differs from the build this server carries", () => {
  it("deploys, with every file new, and the card can say what happened", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log", "warn");
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    const s = d.status();
    assert.equal(s.state, "current");
    assert.deepEqual(s.bundle, { build: BUILD_B, version: "1.28.0" });
    assert.equal(s.page?.build, BUILD_B);
    assert.equal(s.page?.version, "1.28.0");
    assert.ok(s.page?.at !== null && s.page?.at !== undefined && Math.abs(s.page.at - Date.now()) < 60_000);
    assert.deepEqual(s.files, { uploaded: 6, held: 0 });
    assert.equal(s.error, null);
    assert.equal(puts(), 1);
    assert.ok(lines().some((l) => l.startsWith("[servicecue-deploy] deploying build bbbbbbbbbbbb as 1.28.0: the page serves build aaaaaaaaaaaa")), lines().join("\n"));
    assert.ok(lines().some((l) => /6 files to upload, 0 already on Cloudflare/.test(l)));
    assert.ok(lines().some((l) => /deployed build bbbbbbbbbbbb as 1\.28\.0: 6 files uploaded, 0 already on Cloudflare/.test(l)));
  });

  it("deploys with nothing new to upload", async () => {
    const { files } = (await import("./servicecue-cloudflare.js")).readBundle(bundle.dir);
    for (const f of files) fake.held.add(f.hash);
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.deepEqual(d.status().files, { uploaded: 0, held: 6 });
    assert.equal(fake.uploaded.size, 0);
    assert.equal(puts(), 1);
  });

  it("uploads only the files that are new", async () => {
    const { files } = (await import("./servicecue-cloudflare.js")).readBundle(bundle.dir);
    for (const f of files.slice(0, 5)) fake.held.add(f.hash);
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.deepEqual(d.status().files, { uploaded: 1, held: 5 });
    assert.equal(fake.uploaded.size, 1);
  });

  it("deploys to a page that reports no build: a Worker from before it did", async () => {
    const d = makeDeployer();
    d.consider(null);
    await d.settled();
    assert.equal(d.status().state, "current");
    assert.equal(puts(), 1);
  });

  it("is told the build is the same after a deploy, and does not deploy again", async (t) => {
    recordConsole(t);
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    // The page's next status read may still show the old build for a moment.
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(puts(), 1, "a second deploy of what was just deployed");
    assert.equal(d.status().state, "current");
  });
});

describe("when the page is already the build this server carries", () => {
  it("does nothing to it, says so once however often it is asked, and reads the deployed version once", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log");
    fake.deployed = { tag: BUILD_B, message: "Stage Utility 1.27.0", at: new Date().toISOString() };
    const d = makeDeployer();
    for (let i = 0; i < 4; i++) {
      d.consider(BUILD_B);
      await d.settled();
    }
    assert.equal(puts(), 0);
    assert.equal(fake.to("POST", `/accounts/${ACCOUNT_ID}/workers/scripts/servicecue/assets-upload-session`).length, 0);
    assert.equal(fake.to("GET", `/accounts/${ACCOUNT_ID}/workers/scripts/servicecue/deployments`).length, 1, "what Cloudflare says about the page is read once");
    const s = d.status();
    assert.equal(s.state, "current");
    assert.equal(s.page?.version, "1.27.0");
    assert.ok(s.page?.at);
    assert.equal(lines().filter((l) => /the page is current/.test(l)).length, 1, lines().join("\n"));
  });
});

describe("with no token, or no copy of the page", () => {
  it("does nothing without a token, and says so once", async (t) => {
    world.creds = null;
    const heard = recordConsole(t);
    const lines = () => heard.text("log");
    const d = makeDeployer();
    for (let i = 0; i < 3; i++) {
      d.consider(BUILD_A);
      await d.settled();
    }
    assert.equal(apiCalls(), 0);
    assert.equal(d.status().state, "off");
    assert.equal(d.status().token, "");
    assert.equal(lines().filter((l) => /no Cloudflare API token is set/.test(l)).length, 1);
  });

  it("says there is no copy of the page when this build has no bundle, and why when its bundle failed", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log");
    fs.rmSync(bundle.dir, { recursive: true });
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    let s = d.status();
    assert.equal(s.state, "no-bundle");
    assert.equal(s.bundle, null);
    assert.match(s.noBundle ?? "", /this build has no copy of the page: it has no build\/servicecue\/deploy.json/);
    assert.equal(apiCalls(), 0);

    fs.writeFileSync(`${bundle.dir}.failed`, "deadbeef\nvite could not load the config\n");
    d.consider(BUILD_A);
    await d.settled();
    s = d.status();
    assert.match(s.noBundle ?? "", /its bundle failed \(vite could not load the config\)/);
    assert.ok(lines().some((l) => /nothing to deploy: this build has no copy of the page: its bundle failed/.test(l)));
    fs.rmSync(`${bundle.dir}.failed`);
  });

  it("names no file on this server in the status the page shows when the bundle cannot be read", { skip: process.getuid?.() === 0 ? "root can read a file with no permissions" : false }, async (t) => {
    recordConsole(t);
    const manifest = `${bundle.dir}/deploy.json`;
    fs.chmodSync(manifest, 0o000);
    t.after(() => { if (fs.existsSync(manifest)) fs.chmodSync(manifest, 0o600); }); // the afterEach may have removed the folder
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    const s = d.status();
    assert.equal(s.state, "no-bundle");
    assert.ok(s.noBundle, "no reason was given");
    assert.ok(!s.noBundle.includes(bundle.dir), `the status names the bundle's folder: ${s.noBundle}`);
    assert.ok(!s.noBundle.includes("deploy.json'"), `the status quotes a path: ${s.noBundle}`);
  });
});

describe("the no-downgrade rule", () => {
  const deployedFrom = (version: string) => {
    fake.deployed = { tag: BUILD_A, message: `Stage Utility ${version}`, at: new Date().toISOString() };
  };

  it("leaves a page deployed from a newer version alone, says so once, and does not ask Cloudflare again", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log");
    world.version = "1.27.0";
    deployedFrom("1.28.0");
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(d.status().state, "newer");
    assert.equal(puts(), 0);
    assert.equal(d.status().page?.version, "1.28.0");
    assert.equal(d.status().runningVersion, "1.27.0");
    const calls = apiCalls();
    for (let i = 0; i < 3; i++) {
      d.consider(BUILD_A);
      await d.settled();
    }
    assert.equal(apiCalls(), calls, "the same question was put to Cloudflare again");
    assert.equal(lines().filter((l) => /newer than this server's 1\.27\.0/.test(l)).length, 1, lines().join("\n"));
  });

  it("compares the RUNNING version, not the one deploy.json was made at", async (t) => {
    recordConsole(t);
    // A release that changed nothing the page is built from leaves deploy.json at an earlier version.
    // Stale and lower than the page's: a rule that read it would deploy over a newer page...
    bundle.remove();
    bundle = writeBundle({ manifest: { version: "1.20.0" } });
    world.version = "1.26.0";
    deployedFrom("1.27.0");
    let d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(puts(), 0, "deploy.json's old version let a downgrade through");
    assert.equal(d.status().state, "newer");

    // ...and stale and higher than the page's would refuse a deploy that is no downgrade at all.
    fake.reset();
    bundle.remove();
    bundle = writeBundle({ manifest: { version: "1.99.0" } });
    world.version = "1.28.0";
    deployedFrom("1.27.0");
    d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(puts(), 1, "deploy.json's version blocked a deploy over an older page");
    // What is recorded with the upload is the running version too.
    assert.equal((fake.puts[0].metadata.annotations as Record<string, string>)["workers/message"], "Stage Utility 1.28.0");
  });

  it("deploys over a page it cannot tell the version of: one deployed by hand", async (t) => {
    recordConsole(t);
    fake.deployed = { at: new Date().toISOString() };
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(puts(), 1);
  });
});

describe("a service being live", () => {
  it("is never deployed through: waits, says so once, and goes when the service ends", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log");
    world.live = true;
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(d.status().state, "waiting");
    assert.equal(d.status().waitingFor, "live");
    await sleep(100);
    assert.equal(apiCalls(), 0, "Cloudflare was called during a live service");
    assert.equal(lines().filter((l) => /a service is under way \(A PCO service is live, SPL is recording\), so the page is not updated now/.test(l)).length, 1, "said once, naming what is under way, however long the wait");
    assert.deepEqual(d.status().liveReasons, LIVE_REASONS, "the card is not told what a deploy would interrupt");

    world.live = false;
    await reaches(d, "current");
    assert.equal(d.status().waitingFor, null, "a reason for waiting outlived the wait");
    assert.equal(puts(), 1);
  });

  it("waits out the service window on its own account, says until when, and goes when it closes", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log");
    world.windowCloses = Date.now() + 3_600_000;
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(d.status().state, "waiting");
    assert.equal(d.status().waitingFor, "window");
    assert.equal(d.status().waitingUntil, world.windowCloses);
    await sleep(100);
    assert.equal(apiCalls(), 0, "Cloudflare was called inside the service window");
    assert.equal(lines().filter((l) => /the service window is open until \d\d:\d\d( [A-Z][a-z]+day)?, so the page is not updated now/.test(l)).length, 1, lines().join("\n"));

    world.windowCloses = null;
    await reaches(d, "current");
    assert.equal(d.status().waitingUntil, null);
    assert.equal(puts(), 1);
  });

  it("is gone ahead of by an explicit Update the page now, inside the window", async (t) => {
    recordConsole(t);
    world.windowCloses = Date.now() + 3_600_000;
    const d = makeDeployer();
    assert.equal((await d.deployNow()).kind, "deployed");
    assert.equal(puts(), 1);
  });

  it("an Update the page now without override is refused if a service went live during the checks, and goes with it", async (t) => {
    recordConsole(t);
    fake.respond = (r) => {
      if (/\/tokens\/verify$/.test(r.path)) world.live = true;
      return undefined;
    };
    const d = makeDeployer({ ...FAST, nowEveryMs: 0 });
    assert.deepEqual(await d.deployNow(), { kind: "waiting", reasons: LIVE_REASONS });
    assert.equal(puts(), 0, "the page was deployed into a service that went live during the checks, with no override");
    assert.equal((await d.deployNow({ override: true })).kind, "deployed");
    assert.equal(puts(), 1);
    fake.respond = () => undefined;
  });

  it("is checked again just before the upload: a service that went live during the checks is waited out", async (t) => {
    recordConsole(t);
    // The service goes live while the token is being checked, a request that can take up to a minute.
    fake.respond = (r) => {
      if (/\/tokens\/verify$/.test(r.path)) world.live = true;
      return undefined;
    };
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(puts(), 0, "the page was deployed into a service that went live during the checks");
    assert.equal(d.status().state, "waiting");
    assert.equal(d.status().waitingFor, "live");
    fake.respond = () => undefined;
    world.live = false;
    await reaches(d, "current");
    assert.equal(puts(), 1);
  });

  it("is checked again just before the upload for the window too", async (t) => {
    recordConsole(t);
    fake.respond = (r) => {
      if (/\/tokens\/verify$/.test(r.path)) world.windowCloses = Date.now() + 3_600_000;
      return undefined;
    };
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(puts(), 0);
    assert.equal(d.status().waitingFor, "window");
  });

  it("names the same reason for a hold seen just before the upload as for one seen at the start", async (t) => {
    recordConsole(t);
    // One state of the world, read twice: at the start with nothing holding, and again
    // after the checks with both the times unknown and a window open. The two ladders
    // are one, so the reason is the one the first read names for that world: unknown.
    fake.respond = (r) => {
      if (/\/tokens\/verify$/.test(r.path)) {
        world.known = false;
        world.windowCloses = Date.now() + 3_600_000;
      }
      return undefined;
    };
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(puts(), 0);
    const late = d.status().waitingFor;
    fake.respond = () => undefined;
    d.stop();
    const early = makeDeployer();
    early.consider(BUILD_A);
    await early.settled();
    assert.equal(late, early.status().waitingFor, "the late check and the early one name different reasons for one world");
  });

  it("stops waiting when the publisher stops", async (t) => {
    recordConsole(t);
    world.live = true;
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    d.stop();
    world.live = false;
    await sleep(100);
    assert.equal(apiCalls(), 0, "a stopped publisher still deployed");
    assert.equal(d.status().state, "unchecked");
  });
});

describe("a failure", () => {
  it("leaves nothing claiming success, keeps Cloudflare's code and words, and is tried again on the backoff", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log", "warn");
    let broken = true;
    fake.respond = (r) => (broken && r.path.startsWith(`/accounts/${ACCOUNT_ID}/workers/assets/upload`) ? failure(500, 10013, "internal error, try again") : undefined);
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    let s = d.status();
    assert.equal(s.state, "failed");
    assert.equal(puts(), 0, "the Worker was uploaded after its files failed");
    assert.equal(s.files, null, "files claimed uploaded");
    assert.notEqual(s.page?.build, BUILD_B, "the page is claimed to be the new build");
    assert.deepEqual({ code: s.error?.code, status: s.error?.status, step: s.error?.step, refused: s.error?.refused }, { code: 10013, status: 500, step: "upload the files", refused: false });
    assert.match(s.error?.message ?? "", /internal error, try again/);
    assert.ok(s.error?.retryAt && s.error.retryAt > Date.now() - 1);
    assert.ok(lines().some((l) => /the update failed at "upload the files" \(HTTP 500, code 10013\): internal error, try again\. The page is unchanged\. Trying again in/.test(l)), lines().join("\n"));

    broken = false;
    await reaches(d, "current");
    s = d.status();
    assert.equal(s.error, null);
    assert.equal(puts(), 1);
  });

  it("is still tried again when a status read lands inside the backoff: that read does not take the retry with it", async (t) => {
    recordConsole(t);
    let broken = true;
    fake.respond = (r) => (broken && r.method === "PUT" ? failure(500, 1, "down") : undefined);
    const d = makeDeployer({ ...FAST, backoffMinMs: 80, backoffMaxMs: 80 });
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(d.status().state, "failed");
    broken = false;
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(d.status().state, "failed", "the backoff was not waited out");
    await reaches(d, "current");
    assert.equal(puts(), 1);
  });

  it("is not tried again before its backoff is up, whatever the page reports", async (t) => {
    recordConsole(t);
    fake.respond = (r) => (r.path.endsWith("/assets-upload-session") ? failure(500, 1, "down") : undefined);
    const d = makeDeployer({ ...FAST, backoffMinMs: 60_000, backoffMaxMs: 60_000 });
    d.consider(BUILD_A);
    await d.settled();
    const calls = apiCalls();
    for (let i = 0; i < 3; i++) {
      d.consider(BUILD_A);
      await d.settled();
    }
    assert.equal(apiCalls(), calls, "a status read retried inside the backoff");
    assert.ok((d.status().error?.retryAt ?? 0) > Date.now() + 50_000);
  });

  it("doubles its wait up to the ceiling: a minute, then two, to once an hour", () => {
    // The publisher's own function, with the deployer's numbers.
    const waits = [1, 2, 3, 4, 5, 6, 7, 8, 12].map((n) => backoffMs(n, DEFAULT_DEPLOY_TIMINGS.backoffMinMs, DEFAULT_DEPLOY_TIMINGS.backoffMaxMs) / 60_000);
    assert.deepEqual(waits, [1, 2, 4, 8, 16, 32, 60, 60, 60]);
  });

  it("is not retried when the token is refused (401 on a deploy, 403 reading a current page) until the token changes", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log", "warn");
    const cases: { name: string; page: string; refuse(): void; code: number; mends(): void }[] = [
      { name: "401 on a deploy", page: BUILD_A, refuse: () => void (fake.token = "a-different-token-0123456789abcdef"), code: 1000, mends: () => void (fake.token = API_TOKEN) },
      {
        name: "403 reading a page that is current",
        page: BUILD_B,
        refuse: () => void (fake.respond = (r) => (r.path.endsWith("/deployments") ? failure(403, 10000, "Authentication error") : undefined)),
        code: 10000,
        mends: () => void (fake.respond = () => undefined),
      },
    ];
    for (const c of cases) {
      fake.reset();
      c.refuse();
      const d = makeDeployer();
      d.consider(c.page);
      await d.settled();
      const s = d.status();
      assert.equal(s.state, "failed", c.name);
      assert.equal(s.error?.refused, true, c.name);
      assert.equal(s.error?.retryAt, null, c.name);
      assert.equal(s.error?.code, c.code, c.name);
      assert.equal(puts(), 0);
      assert.ok(lines().some((l) => /Not trying again until the token changes/.test(l)));

      const calls = apiCalls();
      await sleep(120);
      d.consider(c.page);
      d.consider(c.page);
      await d.settled();
      assert.equal(apiCalls(), calls, `${c.name}: a refused token was tried again on its own`);

      // The token is replaced: that is the one thing that lifts the hold.
      c.mends();
      await d.credentialsChanged();
      await d.settled();
      assert.equal(d.status().state, "current", c.name);
      assert.equal(d.status().error, null, c.name);
      d.stop();
    }
  });

  it("is a failed read and not a failed page when a current page cannot be read about", async (t) => {
    recordConsole(t);
    fake.respond = (r) => (r.path.endsWith("/deployments") ? failure(500, 1, "down") : undefined);
    const d = makeDeployer({ ...FAST, backoffMinMs: 60_000, backoffMaxMs: 60_000 });
    d.consider(BUILD_B);
    await d.settled();
    const s = d.status();
    assert.equal(s.state, "current");
    assert.equal(s.error?.step, "read the deployed version");
    assert.equal(s.page?.at, null);
  });
});

describe("a deploy whose answer was lost", () => {
  // Cloudflare swapped the Worker and the answer to the script PUT never arrived, or came back a 5xx. A deploy asked for
  // with no page read behind it (publishing off, or not yet verified) has no retry to settle it, so the deployer asks.
  const SCRIPT_PUT = (r: { method: string; path: string }) => r.method === "PUT" && r.path.startsWith(`/accounts/${ACCOUNT_ID}/workers/scripts/`);

  for (const [name, lost] of [
    ["the connection drops", "drop"],
    ["Cloudflare answers 502", failure(502, 10013, "bad gateway")],
  ] as const) {
    it(`counts as deployed when Cloudflare holds this build: ${name}`, async (t) => {
      const heard = recordConsole(t);
      const lines = () => heard.text("log", "warn");
      fake.lose = (r) => (SCRIPT_PUT(r) ? lost : undefined);
      const d = makeDeployer();
      let told = 0;
      d.onDeployed(() => (told += 1));
      const outcome = await d.deployNow();
      assert.equal(fake.deployed?.tag, BUILD_B, "Cloudflare did not take the deploy; the test is not testing a lost answer");
      assert.equal(outcome.kind, "deployed", JSON.stringify(outcome));
      const s = d.status();
      assert.equal(s.state, "current");
      assert.equal(s.error, null);
      assert.equal(s.page?.build, BUILD_B);
      assert.equal(told, 1, "a held publisher was not told the page was deployed");
      assert.equal(puts(), 1);
      assert.ok(lines().some((l) => /^\[servicecue-deploy\] the update failed at "upload the Worker" .*, but Cloudflare holds build bbbbbbbbbbbb as 1\.28\.0: it went through/.test(l)), lines().join("\n"));
      assert.ok(!lines().some((l) => /The page is unchanged/.test(l)), "a deploy that went through was said to have left the page unchanged");
    });
  }

  it("is not known when what Cloudflare holds cannot be read either, and says so instead of the page being unchanged", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log", "warn");
    fake.lose = (r) => (SCRIPT_PUT(r) ? "drop" : undefined);
    fake.respond = (r) => (fake.puts.length > 0 && r.method === "GET" && r.path.endsWith("/deployments") ? failure(500, 10013, "internal error") : undefined);
    const d = makeDeployer();
    const outcome = await d.deployNow();
    assert.equal(outcome.kind, "failed");
    assert.equal(d.status().state, "failed");
    assert.equal(d.status().error?.unsure, true, "the card was not told whether the page took it is not known");
    assert.equal(outcome.kind === "failed" && outcome.unsure, true, "the caller (Update the page now) was not told whether the page took it is not known");
    assert.ok(lines().some((l) => /what Cloudflare holds could not be read to see whether it went through: .*internal error/.test(l)), lines().join("\n"));
    assert.ok(lines().some((l) => /the update failed at "upload the Worker" \(no answer\).*Whether the page took it is not known\./.test(l)), lines().join("\n"));
    assert.ok(!lines().some((l) => /The page is unchanged/.test(l)), lines().join("\n"));
  });

  // A 502 the fake never applies, with Cloudflare already holding a near miss: each half of "this build at this version" is needed.
  for (const [name, held, confirmDowngrade] of [
    ["this build at another version", { tag: BUILD_B, message: "Stage Utility 1.20.0" }, false],
    ["another build at this version", { tag: BUILD_A, message: "Stage Utility 1.28.0" }, true],
  ] as const) {
    it(`is a failure when Cloudflare holds ${name}`, async (t) => {
      const heard = recordConsole(t);
      const lines = () => heard.text("log", "warn");
      fake.deployed = { ...held, at: new Date().toISOString() };
      fake.respond = (r) => (SCRIPT_PUT(r) ? failure(502, 10013, "bad gateway") : undefined);
      const d = makeDeployer();
      const outcome = await d.deployNow({ confirmDowngrade });
      assert.equal(outcome.kind, "failed", JSON.stringify(outcome));
      assert.equal(d.status().state, "failed");
      assert.ok(!lines().some((l) => /it went through/.test(l)), lines().join("\n"));
    });
  }

  it("is only asked about for the script upload: an earlier step's failure cannot have changed the page", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log", "warn");
    let checked = false;
    fake.lose = (r) => {
      if (r.method !== "GET" || !r.path.endsWith("/settings")) return undefined;
      checked = true;
      return "drop";
    };
    // Were Cloudflare asked after that, it could not answer, and the failure would read as not known.
    fake.respond = (r) => (checked && r.method === "GET" && r.path.endsWith("/deployments") ? failure(500, 10013, "internal error") : undefined);
    const d = makeDeployer();
    assert.equal((await d.deployNow()).kind, "failed");
    assert.equal(d.status().error?.step, "check the Worker exists");
    assert.equal(d.status().error?.unsure, undefined, "a failure before the upload was reported as one the page may have taken");
    assert.ok(lines().some((l) => /at "check the Worker exists" \(no answer\).*The page is unchanged\./.test(l)), lines().join("\n"));
  });

  it("is a failure when Cloudflare does not hold this build: the answer was an answer", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log", "warn");
    fake.respond = (r) => (SCRIPT_PUT(r) ? failure(502, 10013, "bad gateway") : undefined);
    const d = makeDeployer();
    assert.equal((await d.deployNow()).kind, "failed");
    assert.ok(lines().some((l) => /the update failed at "upload the Worker" \(HTTP 502, code 10013\): bad gateway\. The page is unchanged\./.test(l)), lines().join("\n"));
  });
});

describe("Update the page now", () => {
  const deployedFrom = (version: string) => {
    fake.deployed = { tag: BUILD_A, message: `Stage Utility ${version}`, at: new Date().toISOString() };
  };

  it("deploys over an older page, without a confirmation", async (t) => {
    recordConsole(t);
    deployedFrom("1.20.0");
    const d = makeDeployer();
    const outcome = await d.deployNow();
    assert.deepEqual(outcome, { kind: "deployed", uploaded: 6, held: 0 });
    assert.equal(puts(), 1);
  });

  it("will not roll a newer page back without confirmDowngrade, and does with it", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log");
    world.version = "1.27.0";
    deployedFrom("1.28.0");
    const d = makeDeployer();
    const refused = await d.deployNow();
    assert.deepEqual(refused, { kind: "newer", pageVersion: "1.28.0", runningVersion: "1.27.0" });
    assert.equal(puts(), 0);
    assert.equal(d.status().state, "newer");

    assert.deepEqual(await d.deployNow({ confirmDowngrade: false }), refused);
    assert.equal(puts(), 0);

    const outcome = await d.deployNow({ confirmDowngrade: true });
    assert.equal(outcome.kind, "deployed");
    assert.equal(puts(), 1);
    assert.equal(d.status().state, "current");
    assert.equal(d.status().page?.version, "1.27.0", "what is recorded now is the version that deployed it");
    assert.ok(lines().some((l) => /over a page left alone until now, as confirmed/.test(l)));
  });

  it("is not made while a service is under way, and says what it would interrupt", async (t) => {
    recordConsole(t);
    world.live = true;
    const d = makeDeployer();
    assert.deepEqual(await d.deployNow({ confirmDowngrade: true }), { kind: "waiting", reasons: LIVE_REASONS });
    assert.equal(apiCalls(), 0);
  });

  it("is made while a service is under way with override, as the app's own Update now is, and the override is logged once", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log", "warn");
    world.live = true;
    const d = makeDeployer({ ...FAST, nowEveryMs: 0 });
    const outcome = await d.deployNow({ override: true });
    assert.deepEqual(outcome, { kind: "deployed", uploaded: 6, held: 0, overrode: LIVE_REASONS });
    assert.equal(puts(), 1);
    const said = lines().filter((l) => l.startsWith("[servicecue-deploy] Update the page now goes ahead while a service is under way"));
    assert.deepEqual(said, ["[servicecue-deploy] Update the page now goes ahead while a service is under way (A PCO service is live, SPL is recording): overridden, as asked"]);
    // Nothing under way: an override is not one, and says nothing.
    world.live = false;
    fake.deployed = null;
    d.consider("dddddddddddd");
    await d.settled();
    heard.lines.length = 0;
    const plain = await d.deployNow({ override: true });
    assert.equal(plain.kind, "deployed");
    assert.equal("overrode" in plain, false);
    assert.equal(lines().some((l) => /overridden, as asked/.test(l)), false, lines().join("\n"));
  });

  it("composes override with confirmDowngrade: a newer page under a live service needs both", async (t) => {
    recordConsole(t);
    world.live = true;
    world.version = "1.27.0";
    fake.deployed = { tag: BUILD_A, message: "Stage Utility 1.28.0", at: new Date().toISOString() };
    const d = makeDeployer({ ...FAST, nowEveryMs: 0 });
    d.consider(BUILD_A);
    await d.settled();
    assert.deepEqual(await d.deployNow({ confirmDowngrade: true }), { kind: "waiting", reasons: LIVE_REASONS });
    assert.equal((await d.deployNow({ override: true })).kind, "newer");
    assert.equal(puts(), 0);
    assert.equal((await d.deployNow({ override: true, confirmDowngrade: true })).kind, "deployed");
    assert.equal(puts(), 1);
  });

  it("says there is no token, and no copy of the page, without calling Cloudflare", async (t) => {
    recordConsole(t);
    world.creds = null;
    const d = makeDeployer();
    assert.deepEqual(await d.deployNow(), { kind: "off" });
    world.creds = CREDS;
    fs.rmSync(bundle.dir, { recursive: true });
    assert.equal((await d.deployNow()).kind, "no-bundle");
    assert.equal(apiCalls(), 0);
  });

  it("answers current, and uploads nothing, when the page is already this build", async (t) => {
    recordConsole(t);
    const d = makeDeployer();
    d.consider(BUILD_B);
    await d.settled();
    assert.deepEqual(await d.deployNow(), { kind: "current" });
    assert.equal(puts(), 0);
  });

  it("goes ahead of a refused token and of a backoff: somebody asked", async (t) => {
    recordConsole(t);
    fake.token = "a-different-token-0123456789abcdef";
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(d.status().error?.refused, true);
    fake.token = API_TOKEN;
    assert.equal((await d.deployNow()).kind, "deployed");
  });

  it("reports a failure to the caller", async (t) => {
    recordConsole(t);
    fake.respond = (r) => (r.method === "PUT" ? failure(400, 10021, "bad module") : undefined);
    const d = makeDeployer();
    const outcome = await d.deployNow();
    assert.equal(outcome.kind, "failed");
    assert.match((outcome as { message: string }).message, /bad module/);
    assert.equal(d.status().state, "failed");
  });
});

describe("telling the publisher", () => {
  it("says so after every deploy that went through, on its own account and asked for, and never after one that did not", async (t) => {
    recordConsole(t);
    const d = makeDeployer();
    let told = 0;
    d.onDeployed(() => (told += 1));
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(told, 1, "an automatic deploy was not reported");
    fake.respond = (r) => (r.method === "PUT" ? failure(400, 10021, "bad module") : undefined);
    const failed = makeDeployer();
    let toldFailed = 0;
    failed.onDeployed(() => (toldFailed += 1));
    assert.equal((await failed.deployNow()).kind, "failed");
    assert.equal(toldFailed, 0, "a failed deploy was reported as one that went through");
    fake.respond = () => undefined;
    fake.deployed = { tag: BUILD_A, message: "Stage Utility 1.20.0", at: new Date().toISOString() };
    const asked = makeDeployer();
    let toldAsked = 0;
    asked.onDeployed(() => (toldAsked += 1));
    assert.equal((await asked.deployNow()).kind, "deployed");
    assert.equal(toldAsked, 1, "Update the page now was not reported");
  });
});

describe("one deploy at a time", () => {
  it("shares a deploy between every request that arrives during it", async (t) => {
    recordConsole(t);
    // Slow enough that the others arrive while the first is under way.
    fake.respond = async (r) => {
      if (r.method === "PUT") await sleep(80);
      return undefined;
    };
    const d = makeDeployer();
    d.consider(BUILD_A);
    const [a, b, c] = await Promise.all([d.deployNow(), d.deployNow({ confirmDowngrade: true }), d.deployNow()]);
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(puts(), 1, "two deploys ran at once");
    assert.equal(fake.to("POST", `/accounts/${ACCOUNT_ID}/workers/scripts/servicecue/assets-upload-session`).length, 1);
    for (const o of [a, b, c]) assert.deepEqual(o, { kind: "deployed", uploaded: 6, held: 0 });
  });
});

describe("one deploy at a time, from the publisher too", () => {
  it("does not start a second deploy when the page's status is read again during one", async (t) => {
    recordConsole(t);
    fake.respond = async (r) => {
      if (r.method === "PUT") await sleep(80);
      return undefined;
    };
    const d = makeDeployer();
    d.consider(BUILD_A);
    await reaches(d, "updating");
    // Every status read of the next minute lands in the middle of it.
    d.consider(BUILD_A);
    d.consider(null);
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(puts(), 1, "a status read during a deploy started another");
    assert.equal(fake.to("POST", `/accounts/${ACCOUNT_ID}/workers/scripts/servicecue/assets-upload-session`).length, 1);
  });
});

describe("another server at the same version", () => {
  const deployedBy = (build: string, version: string) => {
    fake.deployed = { tag: build, message: `Stage Utility ${version}`, at: new Date().toISOString() };
  };

  it("leaves a page deployed from the same version by another build alone, so two servers do not undo each other", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log");
    // The other server's build; this server carries BUILD_B, both at 1.28.0.
    deployedBy(BUILD_A, "1.28.0");
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(d.status().state, "other-build");
    assert.equal(puts(), 0, "a server undid another's deploy at the same version");
    const calls = apiCalls();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(apiCalls(), calls, "the same question was put to Cloudflare again");
    assert.equal(lines().filter((l) => /another build than its bbbbbbbbbbbb, so it is left as it is/.test(l)).length, 1, lines().join("\n"));
  });

  it("is not a flip-flop between two servers: the one that deployed second is not deployed over by the first", async (t) => {
    recordConsole(t);
    const second = writeBundle({ manifest: { build: BUILD_A } });
    try {
      const first = makeDeployer();
      first.consider("cccccccccccc");
      await first.settled();
      assert.equal(puts(), 1, "the first server deploys over an older page");
      const other = new ServiceCueDeployer({ bundleDir: second.dir, version: () => "1.28.0", installedVersion: () => "1.28.0", serviceActivity: () => activityOf(false), windowCloses: () => null, unknownHolds: () => false, credentials: async () => CREDS, apiOrigin: cloudflareOrigin(fake.origin), timings: FAST });
      deployers.push(other);
      // The first server's page is what the other reads: another build, the same version.
      other.consider(BUILD_B);
      await other.settled();
      assert.equal(other.status().state, "other-build");
      assert.equal(puts(), 1, "the second server deployed over the first's");
      // And the first, reading its own page, leaves it be.
      first.consider(BUILD_B);
      await first.settled();
      assert.equal(puts(), 1);
    } finally {
      second.remove();
    }
  });

  it("deploys when the version is the same and the page has no recorded build, and over an older prerelease of the same release", async (t) => {
    recordConsole(t);
    fake.deployed = { message: "Stage Utility 1.28.0", at: new Date().toISOString() };
    let d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(puts(), 1);
    fake.reset();
    deployedBy(BUILD_A, "1.28.0-beta.3");
    d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(puts(), 1);
  });

  it("is replaced by Update the page now only with the confirmation", async (t) => {
    recordConsole(t);
    deployedBy(BUILD_A, "1.28.0");
    const d = makeDeployer();
    assert.deepEqual(await d.deployNow(), { kind: "other-build", pageBuild: BUILD_A, version: "1.28.0" });
    assert.equal(puts(), 0);
    assert.equal((await d.deployNow({ confirmDowngrade: true })).kind, "deployed");
    assert.equal(puts(), 1);
  });
});

describe("a live state that is not known", () => {
  it("counts as live on the server's own account: after a restart, or a Planning Center outage, nothing is deployed until the service times are known", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log");
    world.live = false; // as serviceActivity() is, after a restart, until the first Planning Center read
    world.known = false;
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(d.status().state, "waiting");
    assert.equal(d.status().waitingFor, "unknown");
    await sleep(100);
    assert.equal(apiCalls(), 0, "a deploy went out before the live state was known");
    assert.ok(lines().some((l) => /the service times are not known \(the server has just started, or Planning Center cannot be reached\)/.test(l)));

    world.known = true;
    await reaches(d, "current");
    assert.equal(puts(), 1);
  });

  it("is gone ahead of by an explicit Update the page now, which says so, and never when a service is known to be under way without override", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log");
    world.known = false;
    const d = makeDeployer();
    const outcome = await d.deployNow();
    assert.deepEqual(outcome, { kind: "deployed", uploaded: 6, held: 0, serviceStateUnknown: true });
    assert.equal(puts(), 1);
    assert.ok(lines().some((l) => /with the service state unknown, as asked/.test(l)));

    // A live service, known, wins over unknown.
    fake.reset();
    world.live = true;
    const e = makeDeployer({ ...FAST, nowEveryMs: 0 });
    assert.deepEqual(await e.deployNow({ confirmDowngrade: true }), { kind: "waiting", reasons: LIVE_REASONS });
    assert.equal(apiCalls(), 0);

    // And known, it carries no such word.
    world.live = false;
    world.known = true;
    const known = await e.deployNow();
    assert.equal(known.kind === "deployed" && "serviceStateUnknown" in known, false);
  });
});

describe("credentials that change under an attempt", () => {
  it("do not leave the new token held by the old token's refusal", async (t) => {
    recordConsole(t);
    const NEW_TOKEN = "cf-replacement-token-0123456789ABCDEF_-9";
    fake.token = NEW_TOKEN; // the old token has been revoked
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    fake.respond = async (r) => {
      // The old token's attempt is on the wire when the new one is saved.
      if (r.path === "/user/tokens/verify" && r.authorization === `Bearer ${API_TOKEN}`) await gate;
      return undefined;
    };
    const d = makeDeployer();
    d.consider(BUILD_A);
    await until(() => apiCalls() > 0, "the attempt to reach Cloudflare");
    world.creds = { accountId: ACCOUNT_ID, token: NEW_TOKEN };
    const changed = d.credentialsChanged();
    release();
    await changed;
    await d.settled();
    await d.settled();
    assert.equal(d.status().state, "current", "the stale 401 held the new token");
    assert.equal(d.status().error, null);
    assert.equal(puts(), 1);
  });
});

describe("a deploy that lands after the credentials changed", () => {
  it("records nothing against the new credentials: no current, no memo of the deploy, no listener told", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log", "warn");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    fake.respond = async (r) => {
      if (r.method === "PUT" && r.path.startsWith(`/accounts/${ACCOUNT_ID}/workers/scripts/`)) await gate;
      return undefined;
    };
    const d = makeDeployer();
    let told = 0;
    d.onDeployed(() => (told += 1));
    d.consider(BUILD_A);
    await until(() => fake.requests.some((r) => r.method === "PUT"), "the script PUT under the old credentials");
    world.creds = null; // the token is cleared while the deploy is on the wire
    await d.credentialsChanged();
    release();
    await d.settled();
    await d.settled();
    assert.equal(puts(), 1, "the old credentials' deploy did not land; the test is not testing a late success");
    assert.equal(told, 0, "the late success told the publisher the page was deployed under the new credentials");
    const s = d.status();
    assert.notEqual(s.state, "current");
    assert.notEqual(s.page?.build, BUILD_B, "the late success recorded the page against the new credentials");
    assert.ok(lines().some((l) => /with credentials since replaced, so it is ignored/.test(l)), lines().join("\n"));
  });
});

describe("a read of what is deployed that lands after the credentials changed", () => {
  /** Holds the read of the Worker's deployments under the old credentials, clears them, then lets it answer. */
  async function clearedDuringRead(t: TestContext, pageBuild: string) {
    const heard = recordConsole(t);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const isRead = (r: { method: string; path: string }) => r.method === "GET" && r.path.endsWith("/deployments");
    fake.respond = async (r) => {
      if (isRead(r)) await gate;
      return undefined;
    };
    const d = makeDeployer();
    d.consider(pageBuild);
    await until(() => fake.requests.some(isRead), "the read under the old credentials");
    world.creds = null;
    await d.credentialsChanged();
    release();
    await d.settled();
    await d.settled();
    return { d, lines: () => heard.text("log", "warn") };
  }

  it("deploys nothing under the credentials it began with", async (t) => {
    const { lines } = await clearedDuringRead(t, BUILD_A);
    assert.equal(puts(), 0, "a deploy went out under credentials the operator had cleared");
    assert.ok(lines().some((l) => /reading what is deployed; that was with credentials since replaced/.test(l)), lines().join("\n"));
  });

  it("does not show the page current against the new credentials", async (t) => {
    const { d } = await clearedDuringRead(t, BUILD_B);
    assert.notEqual(d.status().state, "current");
    assert.equal(d.status().page, null, "the stale read was recorded on the card");
  });
});

describe("a deploy that does not change the page", () => {
  /** Deployed by this deployer, and the grace is past: the next reads of the page are the ones that count. */
  async function deployedAndGraceOver(t: TestContext) {
    const heard = recordConsole(t);
    const d = makeDeployer({ ...FAST, justDeployedMs: 20 });
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(puts(), 1);
    await sleep(40);
    return { d, lines: () => heard.text("log", "warn") };
  }
  const read = async (d: ServiceCueDeployer, build: string | null) => {
    d.consider(build);
    await d.settled();
  };

  it("is not the page: two reads past the grace still showing the old build, and Cloudflare holding ours, say so, stop, and never show current", async (t) => {
    const { d, lines } = await deployedAndGraceOver(t);
    await read(d, BUILD_A);
    assert.equal(d.status().state, "current", "one read is not yet a finding");
    assert.equal(d.status().error, null);
    await read(d, BUILD_A);
    const s = d.status();
    assert.equal(s.state, "failed");
    assert.match(s.error?.message ?? "", /^deployed build bbbbbbbbbbbb to Worker 'servicecue', but the page still serves aaaaaaaaaaaa: is that Worker the page\?$/);
    assert.ok(lines().some((l) => /Nothing more is deployed on its own until the credentials or the bundle change/.test(l)));
    const calls = apiCalls();
    const states: string[] = [];
    for (let i = 0; i < 3; i++) {
      await read(d, BUILD_A);
      states.push(d.status().state);
    }
    assert.equal(apiCalls(), calls, "it went on deploying to a Worker that is not the page");
    assert.equal(puts(), 1);
    assert.ok(states.every((x) => x === "failed"), `current was shown: ${states.join(",")}`);

    // New credentials lift it.
    await d.credentialsChanged();
    await d.settled();
    assert.equal(puts(), 2);
  });

  it("is not a finding while the page has had less than the grace to catch up", async (t) => {
    recordConsole(t);
    const d = makeDeployer({ ...FAST, justDeployedMs: 120_000 });
    d.consider(BUILD_A);
    await d.settled();
    for (let i = 0; i < 4; i++) await read(d, BUILD_A);
    assert.equal(d.status().state, "current");
    assert.equal(d.status().error, null);
    assert.equal(puts(), 1);
  });

  it("is lifted when the page later reports this build (slow propagation), whether or not publishing was stopped in between", async (t) => {
    const { d } = await deployedAndGraceOver(t);
    await read(d, BUILD_A);
    await read(d, BUILD_A);
    assert.equal(d.status().state, "failed", "the setup is a server that has said the Worker is not the page");
    d.stop();
    await read(d, BUILD_B);
    assert.equal(d.status().state, "current");
    assert.equal(d.status().error, null);
    const calls = apiCalls();
    await read(d, BUILD_B);
    assert.equal(apiCalls(), calls);
    // And a single old read after that is the start of a new count, not a hold.
    await read(d, BUILD_A);
    assert.notEqual(d.status().state, "failed");
  });

  it("is not tripped, nor cleared, by a read with no build: a Worker whose asset read threw says null", async (t) => {
    const { d } = await deployedAndGraceOver(t);
    for (let i = 0; i < 4; i++) await read(d, null);
    assert.equal(d.status().state, "current");
    assert.equal(d.status().error, null);
    assert.equal(puts(), 1, "a null read made a deploy");
    // Nor does it clear what two real reads found.
    await read(d, BUILD_A);
    await read(d, BUILD_A);
    assert.equal(d.status().state, "failed");
    await read(d, null);
    assert.equal(d.status().state, "failed");
    assert.ok(d.status().error);
  });

  it("is not the Worker's fault when another server has deployed a newer version over it: that is newer", async (t) => {
    const { d, lines } = await deployedAndGraceOver(t);
    fake.deployed = { tag: "cccccccccccc", message: "Stage Utility 99.0.0", at: new Date().toISOString() };
    await read(d, "cccccccccccc");
    await read(d, "cccccccccccc");
    const s = d.status();
    assert.equal(s.state, "newer");
    assert.equal(s.error, null);
    assert.equal(puts(), 1);
    assert.ok(!lines().some((l) => /is that Worker the page/.test(l)), "a newer deploy by another server was called 'not the page'");
  });

  it("is the other-build case when another server at this version deployed over it", async (t) => {
    const { d } = await deployedAndGraceOver(t);
    fake.deployed = { tag: "cccccccccccc", message: "Stage Utility 1.28.0", at: new Date().toISOString() };
    await read(d, "cccccccccccc");
    await read(d, "cccccccccccc");
    assert.equal(d.status().state, "other-build");
    assert.equal(puts(), 1);
  });
});

describe("the state after a decision that deploys nothing", () => {
  it("is the memo's, not whatever came before: newer, then a live service, then its end, is newer again", async (t) => {
    recordConsole(t);
    world.version = "1.27.0";
    fake.deployed = { tag: BUILD_A, message: "Stage Utility 1.28.0", at: new Date().toISOString() };
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(d.status().state, "newer");
    world.live = true;
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(d.status().state, "waiting");
    world.live = false;
    await reaches(d, "newer");
    // Publishing stops and starts: still what it was, never "unchecked" for a page that is known.
    d.stop();
    assert.equal(d.status().state, "newer");
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(d.status().state, "newer");
    assert.equal(puts(), 0);
  });

  it("is failed while a refusal or the backoff holds, not unchecked", async (t) => {
    recordConsole(t);
    fake.token = "a-different-token-0123456789abcdef";
    const d = makeDeployer();
    d.consider(BUILD_A);
    await d.settled();
    d.stop();
    assert.equal(d.status().state, "failed");
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(d.status().state, "failed");
  });
});

describe("Update the page now, repeated", () => {
  it("does not upload a page that is already this build, and lets one deploy through in a minute", async (t) => {
    recordConsole(t);
    const d = makeDeployer();
    assert.equal((await d.deployNow()).kind, "deployed");
    assert.deepEqual(await d.deployNow(), { kind: "current" }, "the page is the build that was just deployed");
    assert.deepEqual(await d.deployNow(), { kind: "current" });
    assert.equal(puts(), 1, "three presses made more than one deploy");

    // The page reads as another build again (somebody else, or a glitch): still not more often than a minute.
    d.consider(BUILD_A);
    await d.settled();
    const limited = await d.deployNow();
    assert.equal(limited.kind, "limited");
    assert.ok(limited.kind === "limited" && limited.retryAfterSec > 0 && limited.retryAfterSec <= 60);
    assert.equal((await d.deployNow()).kind, "limited");
    assert.equal(puts(), 1);
  });

  it("allows another deploy once the minute is up, and does not count a refusal or a failure against it", async (t) => {
    recordConsole(t);
    // A real minute, and the clock moved past it by hand: a 40 ms window was
    // outrun by a loaded machine between the deploy and the press that must be
    // limited. Only Date is moved; timers and the fake Cloudflare stay real.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const d = makeDeployer(FAST);
    fake.respond = (r) => (r.method === "PUT" ? failure(500, 1, "down") : undefined);
    assert.equal((await d.deployNow()).kind, "failed");
    fake.respond = () => undefined;
    assert.equal((await d.deployNow()).kind, "deployed", "a failed deploy used up the minute");
    d.consider(BUILD_A);
    await d.settled();
    assert.equal((await d.deployNow()).kind, "limited");
    t.mock.timers.tick(60_001);
    assert.equal((await d.deployNow()).kind, "deployed");
  });
});

describe("a Worker that is not there", () => {
  it("is a clear failure, and nothing is uploaded: creating a Worker is a manual first step", async (t) => {
    recordConsole(t);
    fake.missingWorker = true;
    const d = makeDeployer();
    const outcome = await d.deployNow();
    assert.equal(outcome.kind, "failed");
    assert.match((outcome as { message: string }).message, /the Worker 'servicecue' does not exist on this account: create it once by hand/);
    assert.equal(puts(), 0);
    assert.equal(fake.requests.filter((r) => r.method === "PUT" || r.method === "POST").length, 0, "something was sent to a Worker that is not there");
  });
});

describe("what the card and the log never carry", () => {
  it("holds neither the API token nor a token Cloudflare handed back, in a status, a log line or a failure", async (t) => {
    const heard = recordConsole(t);
    const everything: string[] = [];
    const d = makeDeployer();
    const snap = () => everything.push(JSON.stringify(d.status()));

    // A success.
    d.consider(BUILD_A);
    await d.settled();
    snap();

    // A failure that echoes what it was sent, as a careless API could.
    fake.reset();
    fake.respond = (r) => {
      if (r.method !== "PUT") return undefined;
      const jwt = (r.bytes.toString("utf8").match(/"jwt":"([^"]+)"/) ?? [])[1] ?? "";
      return failure(400, 10021, `saw ${API_TOKEN} and ${jwt}`);
    };
    const e = makeDeployer({ ...FAST, backoffMinMs: 60_000, backoffMaxMs: 60_000 });
    e.consider(BUILD_A);
    await e.settled();
    everything.push(JSON.stringify(e.status()));
    assert.match(e.status().error?.message ?? "", /\[removed\]/, "the failure did not pass through the redaction");

    // Every level: neither token may reach the log at any of them.
    const text = [heard.everything(), ...everything].join("\n");
    assert.doesNotMatch(text, new RegExp(API_TOKEN), "the API token reached a log line or a status");
    assert.doesNotMatch(text, /\.sig\b/, "an upload or completion token (JWT-shaped) reached a log line or a status");
    assert.equal(e.status().token, "••••", "the card is told a token is stored, not what it is");
  });

  it("cleans an address's password out of a failed read of the credentials, on the card and in the log", async (t) => {
    const heard = recordConsole(t);
    const d = makeDeployer();
    Object.defineProperty(world, "creds", {
      get: () => {
        throw new Error(`EIO: https://user:${API_TOKEN}@host.invalid/x`);
      },
    });
    await d.refresh();
    assert.deepEqual(heard.text("warn"), ["[servicecue-deploy] the Cloudflare credentials could not be read: EIO: https://host.invalid/x"]);
    // Every level, and the card.
    assert.ok(![heard.everything(), JSON.stringify(d.status())].join("\n").includes(API_TOKEN), "the password reached a log line or a status");
  });
});

describe("an update has moved the files and the server has not restarted", () => {
  it("leaves the page alone, says why once, and deploys once the installed version is the one running", async (t) => {
    const heard = recordConsole(t);
    const said = () => heard.text("log").filter((l) => /waits for the restart/.test(l));
    world.installed = "1.29.0";
    const d = makeDeployer();
    for (let i = 0; i < 2; i++) {
      d.consider(BUILD_A);
      await d.settled();
    }
    assert.equal(apiCalls(), 0, "the old server put the new release's page out");
    assert.deepEqual(said(), ["[servicecue-deploy] not updated: 1.29.0 is installed and this server still runs 1.28.0, so the page waits for the restart"]);
    assert.deepEqual(await d.deployNow({ confirmDowngrade: true, override: true }), {
      kind: "no-bundle",
      message: "1.29.0 is installed and this server still runs 1.28.0, so the page waits for the restart",
    });
    assert.equal(apiCalls(), 0);

    world.version = "1.29.0";
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(puts(), 1);
    assert.equal(d.status().page?.version, "1.29.0");
  });

  it("does not go on saying it waits for a service that has ended", async (t) => {
    recordConsole(t);
    world.live = true;
    const d = makeDeployer({ ...FAST, liveRecheckMs: 60_000 });
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(d.status().state, "waiting");
    world.live = false;
    world.installed = "1.29.0";
    d.consider(BUILD_A);
    await d.settled();
    assert.equal(d.status().state, "unchecked");
    assert.equal(puts(), 0);
  });
});

describe("the version rule", () => {
  it("is semver precedence, and a version it cannot read is older", () => {
    assert.equal(isOlderVersion("1.27.0", "1.28.0"), true);
    assert.equal(isOlderVersion("1.28.0", "1.28.0"), false);
    assert.equal(isOlderVersion("1.28.0", "1.28.0-beta.9"), false);
    assert.equal(isOlderVersion("1.28.0-beta.9", "1.28.0"), true);
    assert.equal(isOlderVersion("0.0.0", "1.0.0"), true);
    assert.equal(isOlderVersion("dev", "1.0.0"), true);
  });
});
