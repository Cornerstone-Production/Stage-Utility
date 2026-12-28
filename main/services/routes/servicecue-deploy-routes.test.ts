// The routes behind "Keep the page up to date": the Cloudflare account ID and API token, and "Update
// the page now". Through the real routes, the real stores and the real secrets file.
//
// What these hold: the token is write-only and never in a file a backup carries, it belongs to the
// address it was saved for and a changed address takes it, and each way the deploy can be refused
// reaches the caller as a status and a code it can act on. The deploy itself is the deployer's own
// test; here `deployNow` is told what to answer.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { after, before, beforeEach, describe, it, mock } from "node:test";

import { recordConsole } from "../fixtures/console-record.js";
import { FakeCloudflare, failure } from "../fixtures/fake-cloudflare.js";
import { BUILD_A, BUILD_B, writeBundle } from "../fixtures/deploy-bundle.js";
import { FakeReceiver, waitFor } from "../fixtures/publish-receiver.js";
import { MASK } from "../mask.js";
import { callRoute } from "./route-harness.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-deploy-routes-", { home: true });
// The page's address is on this machine (the receiver sets the switch), and so is "Cloudflare": nothing here leaves it.
const cloudflare = await FakeCloudflare.start();
process.env.STAGE_UTILITY_CLOUDFLARE_API = cloudflare.origin;
// The app's root is a folder this test makes, so the page's copy (build/servicecue/) is one it writes.
const ROOT = path.join(TMP, "root");
const BUNDLE = path.join(ROOT, "build", "servicecue");
await fs.mkdir(ROOT, { recursive: true });
await fs.writeFile(path.join(ROOT, "package.json"), JSON.stringify({ name: "fixture", version: "1.27.0-beta.8" }));
process.env.STAGE_UTILITY_ROOT = ROOT;

const { serviceCuePublishRoutes, TOKEN_CHECK } = await import("./servicecue-publish-routes.js");
const { servicecuePublisher, servicecueDeployer } = await import("../servicecue-publisher-instance.js");
const { readDeployCredentials, saveDeployCredentials } = await import("../servicecue-deploy-store.js");
const { readPublishToken, servicecuePublishStore } = await import("../servicecue-publish-store.js");
const { secretsStore } = await import("../secrets.js");
const { deployApiOrigin, deployerDeps } = await import("../servicecue-publisher-instance.js");
const { serviceWindow } = await import("../service-window.js");
const { stageController } = await import("../stage-controller.js");
const { parsePublishUrl } = await import("../servicecue-publish-rules.js");
const { pkgVersion } = await import("../updater.js");
const { configSnapshot } = await import("../config-snapshot.js");
const { createPushClient } = await import("../servicecue-publish-client.js");
const { stageplotsPublisher } = await import("../stageplots-publish-instance.js");

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const OTHER_ACCOUNT = "fedcba9876543210fedcba9876543210";
const CF_TOKEN = "cf-route-canary-".padEnd(40, "0");
const CF_TOKEN_2 = "cf-route-second-".padEnd(40, "0");
const PUBLISH_TOKEN = "tok-canary-route-".padEnd(40, "0");
const post = (p: string, body: unknown) => callRoute(serviceCuePublishRoutes, p, { method: "POST", body });
const settings = (body: unknown) => post("/api/servicecue/publish", body);
const credentials = (body: unknown) => post("/api/servicecue/publish/deploy-credentials", body);
const deploy = (body: unknown = {}) => post("/api/servicecue/publish/deploy", body);
const generate = () => post("/api/servicecue/publish/generate-token", {});
const get = () => callRoute(serviceCuePublishRoutes, "/api/servicecue/publish");

type Dto = { deploy: { state: string; accountId: string; token: string }; token: string; url: string; deployRemoved?: true };

let page: FakeReceiver;
let other: FakeReceiver;

before(async () => {
  page = await FakeReceiver.start();
  other = await FakeReceiver.start();
});

beforeEach(async () => {
  mock.restoreAll();
  servicecuePublisher.stop();
  await servicecueDeployer.settled();
  await servicecuePublishStore.save({ enabled: false, url: "" });
  await secretsStore.clearSecrets("servicecue-publish");
  await secretsStore.clearSecrets("servicecue-deploy");
  await servicecuePublisher.apply();
  await servicecueDeployer.credentialsChanged();
  cloudflare.reset();
  page.requests.length = 0;
  page.token = null;
  page.respond = (req) => page.worker(req);
});

after(async () => {
  servicecuePublisher.stop();
  await page.close();
  await other.close();
  await cloudflare.close();
});

/** The page's address saved with its publishing token, publishing off. */
const linked = async (origin = page.origin) => assert.equal((await settings({ url: origin, token: PUBLISH_TOKEN })).status, 200);

describe("POST /api/servicecue/publish/deploy-credentials", () => {
  it("stores the account and the token for the page's address, and never returns the token", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log", "warn", "error");
    await linked();
    const r = await credentials({ accountId: ACCOUNT, token: CF_TOKEN });
    assert.equal(r.status, 200);
    const body = r.json as Dto;
    assert.deepEqual({ accountId: body.deploy.accountId, token: body.deploy.token }, { accountId: ACCOUNT, token: MASK });
    assert.equal(r.body.includes(CF_TOKEN), false, "the token is in the response");
    assert.equal((await get()).body.includes(CF_TOKEN), false, "the token is in the settings read");
    assert.deepEqual(await readDeployCredentials(page.origin), { accountId: ACCOUNT, token: CF_TOKEN });
    assert.ok(lines().some((l) => /a Cloudflare API token is set for this page/.test(l)));
  });

  it("keeps the token out of every file a backup carries, and out of secrets.bin as plain text", async () => {
    await linked();
    await credentials({ accountId: ACCOUNT, token: CF_TOKEN });
    assert.equal((await fs.readFile(path.join(TMP, "secrets.bin"))).includes(CF_TOKEN), false, "the token is in secrets.bin as plain text");
    const file = await fs.readFile(path.join(TMP, "servicecue-publish.json"), "utf8");
    assert.equal(file.includes(CF_TOKEN) || file.includes(ACCOUNT), false);
    const bundle = await configSnapshot.build("test");
    assert.equal(JSON.stringify(bundle).includes(CF_TOKEN), false, "the token is in a backup");
  });

  it("needs a page address first: the token is saved for one", async () => {
    const r = await credentials({ accountId: ACCOUNT, token: CF_TOKEN });
    assert.equal(r.status, 400);
    assert.match(String((r.json as { error: string }).error), /Set the page address first/);
    assert.equal(await readDeployCredentials(page.origin), null);
  });

  it("refuses an account ID or a token that cannot be one, and the two apart, and saves nothing", async () => {
    await linked();
    const cases: [unknown, RegExp][] = [
      [{ accountId: "abc", token: CF_TOKEN }, /account ID is 32 letters and digits/],
      [{ accountId: ACCOUNT, token: "short" }, /20 to 256 characters/],
      [{ accountId: ACCOUNT, token: `${CF_TOKEN} x` }, /only letters, digits/],
      [{ accountId: ACCOUNT }, /together/],
      [{ token: CF_TOKEN }, /together/],
      [{ accountId: 5 }, /accountId must be a string/],
      [{ token: ["x"] }, /token must be a string/],
    ];
    for (const [body, why] of cases) {
      const r = await credentials(body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match(String((r.json as { error: string }).error), why);
    }
    assert.equal(await readDeployCredentials(page.origin), null);
  });

  it("keeps the token when the form posts the mask back, and changes the account alone", async () => {
    await linked();
    await credentials({ accountId: ACCOUNT, token: CF_TOKEN });
    assert.equal((await credentials({ accountId: ACCOUNT, token: MASK })).status, 200);
    assert.deepEqual(await readDeployCredentials(page.origin), { accountId: ACCOUNT, token: CF_TOKEN }, "the mask was stored as the token");
    assert.equal((await credentials({ accountId: OTHER_ACCOUNT.toUpperCase() })).status, 200);
    assert.deepEqual(await readDeployCredentials(page.origin), { accountId: OTHER_ACCOUNT, token: CF_TOKEN });
    assert.equal((await credentials({ token: CF_TOKEN_2 })).status, 200);
    assert.deepEqual(await readDeployCredentials(page.origin), { accountId: OTHER_ACCOUNT, token: CF_TOKEN_2 });
  });

  it("clears both with an empty token: updating is on exactly while a token is stored", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log", "warn", "error");
    await linked();
    await credentials({ accountId: ACCOUNT, token: CF_TOKEN });
    const r = await credentials({ token: "" });
    assert.equal(r.status, 200);
    assert.deepEqual({ ...(r.json as Dto).deploy, now: 0 }.token, "");
    assert.equal((r.json as Dto).deploy.accountId, "");
    assert.equal((r.json as Dto).deploy.state, "off");
    assert.equal(await readDeployCredentials(page.origin), null);
    assert.ok(lines().some((l) => /the Cloudflare API token was cleared/.test(l)));
    // An account ID cleared alone leaves a token with no account: both go.
    await credentials({ accountId: ACCOUNT, token: CF_TOKEN });
    assert.equal((await credentials({ accountId: "" })).status, 200);
    assert.equal(await readDeployCredentials(page.origin), null);
  });

  it("is read back for the address it was saved for, and for no other", async () => {
    await linked();
    await credentials({ accountId: ACCOUNT, token: CF_TOKEN });
    assert.equal(await readDeployCredentials(other.origin), null, "credentials for one page were read for another");
    const parsed = parsePublishUrl(other.origin, true);
    assert.ok(parsed.ok);
    await saveDeployCredentials(parsed.origin, { accountId: OTHER_ACCOUNT, token: CF_TOKEN_2 });
    assert.equal(await readDeployCredentials(page.origin), null, "a save for one address left the other's readable");
    assert.deepEqual(await readDeployCredentials(other.origin), { accountId: OTHER_ACCOUNT, token: CF_TOKEN_2 });
  });
});

describe("a changed page address", () => {
  it("takes the Cloudflare credentials with it, even in a save that brings a publishing token for the new address, and says so", async (t) => {
    const heard = recordConsole(t);
    await linked();
    await credentials({ accountId: ACCOUNT, token: CF_TOKEN });
    assert.ok(await readDeployCredentials(page.origin));
    const moved = await settings({ url: other.origin, token: "tok-for-the-other-".padEnd(40, "0") });
    assert.equal(moved.status, 200);
    assert.equal((moved.json as Dto).deployRemoved, true, "the answer does not say the credentials were removed");
    const said = heard.text("log", "warn");
    assert.ok(said.some((l) => /^\[servicecue-deploy\] the page address changed from .* to .*, so the Cloudflare account ID and API token saved for the old address were removed/.test(l)), said.join("\n"));
    // Every level: the token must not reach the log at any of them.
    assert.ok(!heard.text().some((l) => l.includes(CF_TOKEN)), "the token reached the log");
    assert.equal(await readDeployCredentials(page.origin), null);
    assert.equal(await readDeployCredentials(other.origin), null);
    assert.equal((moved.json as Dto).deploy.token, "", "the card still shows a token stored");
    assert.equal((moved.json as Dto).deploy.state, "off");
    assert.equal((await fs.readFile(path.join(TMP, "secrets.bin"))).length > 0, true);
  });

  it("takes them when the address is cleared, and keeps them while the address is unchanged", async () => {
    await linked();
    await credentials({ accountId: ACCOUNT, token: CF_TOKEN });
    assert.equal((await settings({ enabled: false })).status, 200);
    const same = await settings({ url: `${page.origin}/servicecue` });
    assert.equal(same.status, 200, "the same address, written another way");
    assert.equal((same.json as Dto).deployRemoved, undefined, "an unchanged address said the credentials were removed");
    assert.deepEqual(await readDeployCredentials(page.origin), { accountId: ACCOUNT, token: CF_TOKEN });
    assert.equal((await settings({ url: "" })).status, 200);
    assert.equal(await readDeployCredentials(page.origin), null);
  });

  it("puts them back when the save fails, as the publishing token is", async (t) => {
    recordConsole(t);
    await linked();
    await credentials({ accountId: ACCOUNT, token: CF_TOKEN });
    mock.method(servicecuePublishStore, "save", async () => {
      throw new Error("disk full");
    });
    await assert.rejects(settings({ url: other.origin, token: "tok-for-the-other-".padEnd(40, "0") }), /disk full/);
    mock.restoreAll();
    assert.deepEqual(await readDeployCredentials(page.origin), { accountId: ACCOUNT, token: CF_TOKEN }, "a failed save lost the credentials");
    assert.equal(await readPublishToken(page.origin), PUBLISH_TOKEN);
  });
});

describe("POST /api/servicecue/publish/deploy", () => {
  const answers = (outcome: unknown) => {
    const m = mock.method(servicecueDeployer, "deployNow", async () => outcome as never);
    return m;
  };

  it("passes the confirmation and the override on, and only a boolean true is one", async () => {
    const m = answers({ kind: "current" });
    await deploy({});
    await deploy({ confirmDowngrade: false });
    await deploy({ confirmDowngrade: true });
    await deploy({ override: true });
    await deploy({ override: true, confirmDowngrade: true });
    assert.deepEqual(m.mock.calls.map((c) => c.arguments[0]), [
      { confirmDowngrade: false, override: false },
      { confirmDowngrade: false, override: false },
      { confirmDowngrade: true, override: false },
      { confirmDowngrade: false, override: true },
      { confirmDowngrade: true, override: true },
    ]);
    for (const bad of ["true", 1, null]) {
      assert.equal((await deploy({ confirmDowngrade: bad })).status, 400, JSON.stringify(bad));
      assert.equal((await deploy({ override: bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal(m.mock.callCount(), 5, "a request that was refused for its body deployed");
  });

  it("answers what the server decided: deployed and current are 200 with the status", async () => {
    for (const [outcome, already, unknown] of [
      [{ kind: "deployed", uploaded: 3, held: 4 }, undefined, undefined],
      [{ kind: "deployed", uploaded: 3, held: 4, serviceStateUnknown: true }, undefined, "unknown"],
      [{ kind: "current" }, "current", undefined],
    ] as const) {
      answers(outcome);
      const r = await deploy();
      assert.equal(r.status, 200);
      assert.ok((r.json as Dto).deploy, "the answer carries the deploy status");
      assert.equal((r.json as { already?: string }).already, already, "an already-current page says so");
      assert.equal((r.json as { serviceState?: string }).serviceState, unknown, "a deploy that went ahead with the service state unknown says so");
      mock.restoreAll();
    }
  });

  it("refuses with a status and a code the caller can act on", async () => {
    const table: [unknown, number, string, RegExp][] = [
      [{ kind: "off" }, 400, "no-token", /account ID and API token first/],
      [{ kind: "no-bundle", message: "this build has no copy of the page: it has no build/servicecue/deploy.json" }, 409, "no-bundle", /no copy of the page/],
      [{ kind: "waiting", reasons: ["A PCO service is live", "SPL is recording"] }, 409, "service-live", /^Updating the page now would interrupt: A PCO service is live, SPL is recording\. .*override: true/],
      [{ kind: "other-build", pageBuild: "aaaaaaaaaaaa", version: "1.28.0" }, 409, "other-build", /build aaaaaaaaaaaa of this server's own version 1\.28\.0.*confirmDowngrade: true/],
      [{ kind: "limited", retryAfterSec: 42 }, 429, "too-soon", /Try again in 42 seconds/],
      [{ kind: "newer", pageVersion: "1.30.0", runningVersion: "1.28.0" }, 409, "newer", /deployed from 1\.30\.0, which is newer than this server's 1\.28\.0.*confirmDowngrade: true/],
      [{ kind: "failed", message: "down", code: 1, status: 500, step: "upload the files" }, 502, "failed", /could not be updated: down\. It is unchanged/],
      // The upload got no answer and the page could not be read: it may have taken it.
      [{ kind: "failed", message: "no answer", code: null, status: null, step: "upload the Worker", unsure: true }, 502, "failed", /could not be updated: no answer\. Whether the page took it is not known\.$/],
    ];
    for (const [outcome, status, code, message] of table) {
      answers(outcome);
      const r = await deploy();
      const body = r.json as { error: string; code: string; deploy: unknown; pageVersion?: string };
      assert.equal(r.status, status, code);
      assert.equal(body.code, code);
      assert.match(body.error, message);
      assert.ok(body.deploy, `${code}: the answer carries the deploy status`);
      mock.restoreAll();
    }
    answers({ kind: "newer", pageVersion: "1.30.0", runningVersion: "1.28.0" });
    assert.equal(((await deploy()).json as { pageVersion: string }).pageVersion, "1.30.0");
    mock.restoreAll();
    answers({ kind: "limited", retryAfterSec: 42 });
    assert.equal((await deploy()).headers["Retry-After"], "42", "a limited request says when to come back");
    mock.restoreAll();
    answers({ kind: "waiting", reasons: ["Attendance is recording"] });
    assert.deepEqual(((await deploy()).json as { reasons: string[] }).reasons, ["Attendance is recording"], "a live refusal names what is under way");
  });

  it("with no token says so, and calls nothing; with a token and no copy of the page says there is none", async () => {
    await linked();
    const none = await deploy();
    assert.equal(none.status, 400);
    assert.equal((none.json as { code: string }).code, "no-token");
    await credentials({ accountId: ACCOUNT, token: CF_TOKEN });
    await fs.rm(path.dirname(BUNDLE), { recursive: true, force: true });
    const noCopy = await deploy();
    assert.equal(noCopy.status, 409);
    assert.equal((noCopy.json as { code: string }).code, "no-bundle");
    assert.equal((noCopy.json as { deploy: { state: string } }).deploy.state, "no-bundle");
    assert.equal(cloudflare.requests.length, 0, "Cloudflare was called with nothing to send");
  });
});

describe("Update the page now, all the way to Cloudflare", () => {
  it("is refused a rollback without the confirmation, then deploys the page's copy, shows it on the card, and is not repeated", async (t) => {
    recordConsole(t);
    const bundle = writeBundle({ dir: BUNDLE, manifest: { build: BUILD_B } });
    t.after(() => bundle.remove());
    cloudflare.token = CF_TOKEN;
    await linked();
    await credentials({ accountId: ACCOUNT, token: CF_TOKEN });

    // Another server deployed a newer version: not rolled back without being told to.
    cloudflare.deployed = { tag: BUILD_A, message: "Stage Utility 99.0.0", at: new Date().toISOString() };
    servicecueDeployer.consider(BUILD_A);
    await servicecueDeployer.settled();
    assert.equal(cloudflare.puts.length, 0, "left alone by the publisher's own read");
    const refused = await deploy();
    assert.equal(refused.status, 409);
    assert.equal((refused.json as { code: string }).code, "newer");
    assert.equal((refused.json as { pageVersion: string }).pageVersion, "99.0.0");
    assert.equal(cloudflare.puts.length, 0);

    const first = await deploy({ confirmDowngrade: true });
    assert.equal(first.status, 200, first.body);
    const card = (first.json as Dto & { deploy: { page: { build: string; version: string }; files: { uploaded: number; held: number } } }).deploy;
    assert.equal(card.state, "current");
    assert.deepEqual({ build: card.page.build, version: card.page.version }, { build: BUILD_B, version: pkgVersion() });
    assert.deepEqual(card.files, { uploaded: 6, held: 0 });
    assert.equal(cloudflare.puts.length, 1);
    assert.equal(first.body.includes(CF_TOKEN), false);
    assert.equal(cloudflare.requests.find((r) => r.method === "PUT")!.authorization, `Bearer ${CF_TOKEN}`, "the token Cloudflare was sent is the one that was saved");

    // Pressed again, and again: the page is what was deployed, so there is nothing to upload.
    for (let i = 0; i < 2; i++) {
      const again = await deploy();
      assert.equal(again.status, 200);
      assert.equal((again.json as { already?: string }).already, "current");
    }
    assert.equal(cloudflare.puts.length, 1, "three presses made more than one deploy");

    // The page reads as another build: not deployed over twice in a minute.
    servicecueDeployer.consider(BUILD_A);
    await servicecueDeployer.settled();
    const soon = await deploy();
    assert.equal(soon.status, 429);
    assert.ok(Number(soon.headers["Retry-After"]) > 0);
    assert.equal(cloudflare.puts.length, 1);
  });
});

describe("Update the page now while a service is under way, all the way to Cloudflare", () => {
  it("is refused without override, naming what is under way, and deploys with it, logging the override once", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log", "warn", "error");
    const bundle = writeBundle({ dir: BUNDLE, manifest: { build: BUILD_B } });
    t.after(() => bundle.remove());
    cloudflare.token = CF_TOKEN;
    await linked();
    await credentials({ accountId: ACCOUNT, token: CF_TOKEN });
    // Planning Center in an item: the update lock's own reading, through the controller's snapshot.
    const ctl = stageController as unknown as { lastLive: unknown };
    const was = ctl.lastLive;
    t.after(() => {
      ctl.lastLive = was;
    });
    ctl.lastLive = { mode: "item", currentItemId: "item-1" };
    // The one-a-minute limit is the deployer's own, and an earlier test in this file used it up.
    (servicecueDeployer as unknown as { lastNowDeployAt: number }).lastNowDeployAt = 0;

    const refused = await deploy();
    assert.equal(refused.status, 409, refused.body);
    const body = refused.json as { code: string; reasons: string[]; error: string; deploy: { liveReasons: string[] | null } };
    assert.equal(body.code, "service-live");
    assert.deepEqual(body.reasons, ["A PCO service is live"]);
    assert.deepEqual(body.deploy.liveReasons, ["A PCO service is live"], "the card is not told what a deploy would interrupt");
    assert.equal(cloudflare.puts.length, 0, "deployed during a live service without the override");

    const overridden = await deploy({ override: true });
    assert.equal(overridden.status, 200, overridden.body);
    assert.equal(cloudflare.puts.length, 1);
    const said = lines().filter((l) => /^\[servicecue-deploy\] Update the page now goes ahead while a service is under way \(A PCO service is live\): overridden, as asked$/.test(l));
    assert.equal(said.length, 1, lines().join("\n"));
  });
});

/** What generate-token answers: the settings, with the outcome beside them; a refusal adds `error` and `code`. */
type Generated = Dto & { generate: { kind: string; [k: string]: unknown }; generating: unknown; error?: string; code?: string };

describe("POST /api/servicecue/publish/generate-token", () => {
  /** A page that holds PUBLISH_TOKEN and is connected to Cloudflare, whose secret writes reach it as they would. */
  async function connected(t: { after: (fn: () => void) => void }, opts: { pageTakesIt?: boolean } = {}) {
    const bundle = writeBundle({ dir: BUNDLE, manifest: { build: BUILD_B } });
    t.after(() => bundle.remove());
    cloudflare.token = CF_TOKEN;
    page.token = PUBLISH_TOKEN;
    if (opts.pageTakesIt !== false) cloudflare.onSecret = (name, text) => name === "PUBLISH_TOKEN" && (page.token = text);
    await linked();
    await credentials({ accountId: ACCOUNT, token: CF_TOKEN });
  }
  const made = () => cloudflare.secrets.get("PUBLISH_TOKEN") ?? "";
  const was = { ...TOKEN_CHECK };
  // Tries close together, each still allowed a slow answer under a loaded gate.
  beforeEach(() => Object.assign(TOKEN_CHECK, { tries: 3, waitMs: 20, timeoutMs: 5_000 }));
  after(() => Object.assign(TOKEN_CHECK, was));

  it("makes a token, sets it on the Worker, checks the page takes it and saves it here, and the old one stops working", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log", "warn", "error");
    await connected(t);
    assert.equal((await settings({ enabled: true })).status, 200);
    const r = await generate();
    assert.equal(r.status, 200, r.body);
    const body = r.json as Generated;
    assert.equal(body.generate.kind, "ok");
    assert.ok(typeof body.generate.at === "number" && Math.abs(body.generate.at - Date.now()) < 60_000);
    const token = made();
    assert.match(token, /^[A-Za-z0-9_-]{43}$/, "not 32 random bytes as base64url");
    assert.deepEqual(cloudflare.to("PUT", `/accounts/${ACCOUNT}/workers/scripts/servicecue/secrets`).map((s) => s.authorization), [`Bearer ${CF_TOKEN}`]);
    assert.equal(await readPublishToken(page.origin), token, "the new token was not saved for the page");
    assert.equal(body.token, MASK);
    assert.equal(body.generating, null);
    // The publisher takes it from the next send, and the page refuses the old one.
    page.requests.length = 0;
    await waitFor(() => page.requests.some((q) => q.headers.authorization === `Bearer ${token}`), "a send with the new token");
    const origin = parsePublishUrl(page.origin, true);
    assert.ok(origin.ok);
    const old = await createPushClient({ origin: origin.origin, token: PUBLISH_TOKEN }).status();
    assert.deepEqual([old.ok, !old.ok && old.kind], [false, "auth"], "the page still takes the old token");
    assert.ok(lines().some((l) => /^\[servicecue\] the page took the new publishing token on try 1 of 3/.test(l)), lines().join("\n"));
    assert.ok(lines().some((l) => /^\[servicecue\] the new publishing token is saved/.test(l)), lines().join("\n"));
  });

  it("says what it is doing while it runs, and answers a second press with busy", async (t) => {
    recordConsole(t);
    await connected(t);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    cloudflare.respond = async (req) => {
      if (req.path.endsWith("/secrets")) await held;
      return undefined;
    };
    const first = generate();
    await waitFor(() => cloudflare.requests.some((q) => q.path.endsWith("/secrets")), "the secret request");
    assert.deepEqual(((await get()).json as Generated).generating, { step: "secret", tries: 0 });
    const second = await generate();
    assert.equal(second.status, 409);
    assert.equal((second.json as Generated).code, "busy");
    release();
    assert.equal((await first).status, 200);
    assert.equal(((await get()).json as Generated).generating, null);
    assert.equal(cloudflare.to("PUT", `/accounts/${ACCOUNT}/workers/scripts/servicecue/secrets`).length, 1, "the busy press set a secret too");
  });

  it("needs the page address, the Cloudflare connection and this build's copy of the page, and calls nothing without them", async (t) => {
    recordConsole(t);
    const noAddress = await generate();
    assert.deepEqual([noAddress.status, (noAddress.json as Generated).code], [400, "no-address"]);
    await linked();
    const noCloudflare = await generate();
    assert.deepEqual([noCloudflare.status, (noCloudflare.json as Generated).code], [400, "no-cloudflare"]);
    await credentials({ accountId: ACCOUNT, token: CF_TOKEN });
    await fs.rm(path.dirname(BUNDLE), { recursive: true, force: true });
    const noBundle = await generate();
    assert.deepEqual([noBundle.status, (noBundle.json as Generated).code], [409, "no-bundle"]);
    assert.equal(cloudflare.requests.length, 0, "Cloudflare was called");
    assert.equal(await readPublishToken(page.origin), PUBLISH_TOKEN);
  });

  it("changes nothing when Cloudflare refuses the API token: the old token is still saved and still taken", async (t) => {
    recordConsole(t);
    await connected(t);
    cloudflare.respond = (req) => (req.path.endsWith("/secrets") ? failure(403, 10000, "Authentication error") : undefined);
    const r = await generate();
    assert.equal(r.status, 502);
    const body = r.json as Generated;
    assert.deepEqual({ ...body.generate, message: undefined }, { kind: "refused", step: "set the secret", code: 10000, status: 403, unsure: false, message: undefined });
    assert.equal(await readPublishToken(page.origin), PUBLISH_TOKEN);
    assert.equal(page.token, PUBLISH_TOKEN);
  });

  it("says Cloudflare's words for another failure, and that an answer lost may have landed", async (t) => {
    recordConsole(t);
    await connected(t);
    cloudflare.respond = (req) => (req.path.endsWith("/secrets") ? failure(400, 10021, "bad binding") : undefined);
    const clear = await generate();
    assert.equal(clear.status, 502);
    assert.deepEqual((clear.json as Generated).generate, { kind: "cloudflare", step: "set the secret", code: 10021, status: 400, unsure: false, message: "bad binding" });
    cloudflare.respond = (req) => (req.path.endsWith("/secrets") ? failure(503, 10013, "try later") : undefined);
    assert.equal(((await generate()).json as Generated).generate.unsure, true, "a 5xx may have set it, and the outcome says nothing changed");
    assert.equal(await readPublishToken(page.origin), PUBLISH_TOKEN);
  });

  it("does not save a token the page never takes, and says how long it asked", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log", "warn", "error");
    await connected(t, { pageTakesIt: false });
    const r = await generate();
    assert.equal(r.status, 502);
    const outcome = (r.json as Generated).generate;
    assert.equal(outcome.kind, "not-accepted");
    assert.equal(outcome.tries, 3);
    assert.equal(outcome.reached, true, "a page that answered 401 reads as one that could not be reached");
    assert.equal(typeof outcome.afterSec, "number");
    assert.equal(page.requests.filter((q) => q.path === "/_publish/v1/status").length, 3);
    assert.equal(await readPublishToken(page.origin), PUBLISH_TOKEN, "a token the page refused was saved");
    assert.ok(lines().some((l) => /^\[servicecue\] the page did not take the new publishing token after 3 tries/.test(l)), lines().join("\n"));
    assert.equal(lines().filter((l) => l.includes("the connection test")).length, 0, "a generate's tries are logged as a connection test nobody ran");
  });

  it("says a page that never answered could not be reached, rather than that it refused", async (t) => {
    recordConsole(t);
    await connected(t);
    page.respond = () => "drop";
    const r = await generate();
    assert.equal(r.status, 502);
    assert.deepEqual({ ...(r.json as Generated).generate, afterSec: 0 }, { kind: "not-accepted", tries: 3, afterSec: 0, reached: false });
    assert.match(String((r.json as Generated).error), /the page could not be reached in \d+ s/);
  });

  it("does not save a token the page took when a config restore began meanwhile, and says so", async (t) => {
    recordConsole(t);
    await connected(t);
    let restoring = false;
    t.mock.getter(stageplotsPublisher, "restoring", () => restoring);
    page.respond = async (req) => {
      restoring = true;
      return page.worker(req);
    };
    const r = await generate();
    assert.equal(r.status, 500);
    assert.deepEqual((r.json as Generated).generate, { kind: "save-failed", reason: "a config restore began" });
    assert.equal(await readPublishToken(page.origin), PUBLISH_TOKEN);
  });

  it("tries a failed save once more, says a second failure with its reason, puts the slot back, and Generate again recovers", async (t) => {
    const heard = recordConsole(t);
    const lines = () => heard.text("log", "warn", "error");
    await connected(t);
    const real = secretsStore.setSecrets.bind(secretsStore);
    let fail = 1;
    mock.method(secretsStore, "setSecrets", async (slot: string, value: Record<string, string>) => {
      if (slot === "servicecue-publish" && fail-- > 0) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      return real(slot, value);
    });
    const once = await generate();
    assert.equal(once.status, 200, "one failed save was not tried again");
    assert.ok(lines().some((l) => /^\[servicecue\] saving the new publishing token failed \(ENOSPC: no space left on device, write\); trying once more$/.test(l)), lines().join("\n"));
    assert.equal(await readPublishToken(page.origin), made());

    fail = 2;
    const twice = await generate();
    assert.equal(twice.status, 500);
    assert.deepEqual((twice.json as Generated).generate, { kind: "save-failed", reason: "The server's disk is full. The log page has the cause." });
    const kept = await readPublishToken(page.origin);
    assert.notEqual(kept, made(), "the token the save failed on reads as saved");

    const again = await generate();
    assert.equal(again.status, 200);
    assert.equal(await readPublishToken(page.origin), made());
  });

  it("never puts the token in a log line, an answer, an error or a backup, whatever it comes to", async (t) => {
    const heard = recordConsole(t);
    await connected(t);
    const seen: string[] = [];
    const record = async () => {
      const r = await generate();
      seen.push(r.body, (await get()).body, JSON.stringify(await configSnapshot.build("test")));
      return r;
    };
    // Cloudflare and the disk each quote the token back in what they say about a failure.
    const echo = (req: { json?: unknown }) => `could not store ${JSON.stringify(req.json)}`;
    cloudflare.respond = (req) => (req.path.endsWith("/secrets") ? failure(403, 10000, echo(req)) : undefined);
    assert.equal((await record()).status, 502);
    cloudflare.respond = (req) => (req.path.endsWith("/secrets") ? failure(500, 10013, echo(req)) : undefined);
    assert.equal((await record()).status, 502);
    cloudflare.respond = () => undefined;
    const real = secretsStore.setSecrets.bind(secretsStore);
    mock.method(secretsStore, "setSecrets", async (slot: string, value: Record<string, string>) => {
      // A path, too: the reply is shortened from it, and what it was shortened from is logged.
      if (slot === "servicecue-publish") throw new Error(`could not write ${value.token} to /private/tmp/stage/secrets.bin.tmp`);
      return real(slot, value);
    });
    assert.equal((await record()).status, 500);
    mock.restoreAll();
    assert.equal((await record()).status, 200);
    const tokens = cloudflare.to("PUT", `/accounts/${ACCOUNT}/workers/scripts/servicecue/secrets`).map((s) => (s.json as { text: string }).text);
    assert.equal(tokens.length, 4);
    for (const token of tokens) {
      assert.equal(seen.some((text) => text.includes(token)), false, "a token is in an answer, a settings read or a backup");
      // Every level: the token must not reach the log at any of them.
      const logged = heard.text();
      assert.equal(logged.some((l) => l.includes(token)), false, `a token is in the log:\n${logged.filter((l) => l.includes(token)).join("\n")}`);
    }
  });
});

describe("where the server looks for Cloudflare", () => {
  it("is the real API unless the development switch is on and an address is named, and a bad address turns updating off", (t) => {
    const heard = recordConsole(t);
    const named = { STAGE_UTILITY_CLOUDFLARE_API: "http://127.0.0.1:9" };
    assert.equal(deployApiOrigin(named, false), "https://api.cloudflare.com", "a production server was pointed somewhere else");
    assert.equal(deployApiOrigin({}, true), "https://api.cloudflare.com");
    assert.equal(deployApiOrigin(named, true), "http://127.0.0.1:9");
    assert.equal(deployApiOrigin({ STAGE_UTILITY_CLOUDFLARE_API: "https://evil.example" }, true), null);
    const lines = heard.text("error");
    assert.ok(lines.some((l) => /STAGE_UTILITY_CLOUDFLARE_API is not usable .*so the page is not updated from this server/.test(l)), lines.join("\n"));
  });
});

describe("what the deployer reads from the app", () => {
  it("is the app updater's live test, the service window, the service times, the app's version and the app's own page copy", (t) => {
    // The update lock's own check (service-activity.ts), driven by the snapshot the stage controller keeps: an item
    // is live, and the countdown before a service, or an item parked past SERVICE END, is not. service-activity.test.ts
    // holds the recorders and a Planning Center outage to it too.
    const ctl = stageController as unknown as { lastLive: unknown };
    const was = ctl.lastLive;
    t.after(() => {
      ctl.lastLive = was;
      serviceWindow.setWindows([]);
    });
    for (const live of [{ mode: "item", currentItemId: "item-1" }]) {
      ctl.lastLive = live;
      assert.equal(deployerDeps.serviceActivity().active, true, `${JSON.stringify(live)} did not count as live`);
    }
    for (const live of [
      { mode: "preservice", currentItemId: null, targetAt: new Date(Date.now() + 2 * 86_400_000).toISOString() },
      { mode: "item", currentItemId: "item-1", serviceEnded: true },
      { mode: "none", currentItemId: null },
      null,
    ]) {
      ctl.lastLive = live;
      assert.equal(deployerDeps.serviceActivity().active, false, `${JSON.stringify(live)} counted as live`);
    }

    const now = Date.now();
    serviceWindow.setWindows([{ open: now - 60_000, close: now + 600_000 }]);
    assert.equal(deployerDeps.windowCloses(), now + 600_000, "the deployer does not see the service window");
    serviceWindow.setWindows([]);
    assert.equal(deployerDeps.windowCloses(), null);

    // An unknown state holds the deploy as it holds every update: for 30 minutes, then not (service-activity.test.ts).
    t.mock.method(stageController, "serviceTimesKnown", () => false);
    t.mock.method(stageController, "unknownHoldEndsAt", () => Date.now() + 60_000);
    assert.equal(deployerDeps.unknownHolds(), true, "the deployer does not see that the service times are unknown");
    t.mock.method(stageController, "serviceTimesKnown", () => true);
    assert.equal(deployerDeps.unknownHolds(), false);
    assert.equal(deployerDeps.version(), pkgVersion());
    assert.equal(deployerDeps.bundleDir, BUNDLE);
  });
});
