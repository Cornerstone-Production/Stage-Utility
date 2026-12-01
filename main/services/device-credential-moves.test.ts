// A Spectera base station's API password and a pulled camera's password go only
// to the address they were entered for.
//
// Both editors send an unchanged password back as "unchanged" (the wireless
// panel as the mask, the feed editor by leaving it out), and that kept the
// stored value whatever else the save changed. So a patch that moved the address
// handed the password to whatever answered at the new one, on the next dial.
// Driven through wirelessManager.updateConnection and videoService.updateFeed
// and importFeeds, the bodies of their routes. Connections stay disabled and no
// relay is attached, so nothing is dialled, apart from the one enabled Spectera
// case, which dials two loopback HTTPS servers made for the run, and the
// provider switch and the overlapping reconciles, which run fake drivers. The
// import's
// ordinary cases are driven through its route in video-transfer-routes.test.ts.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, test, type TestContext } from "node:test";
import { captureConsole } from "./fixtures/capture-console.js";
import { startSelfSignedServer } from "./fixtures/self-signed-page.js";
import { sleep, until, within } from "./fixtures/within.js";

const TMP = await fs.mkdtemp(path.join(os.tmpdir(), "stage-device-credential-moves-"));
process.env.STAGE_UTILITY_DATA = TMP;
process.env.HOME = path.join(TMP, "home");

const { wirelessManager } = await import("./wireless-manager.js");
const { wirelessSecretSlot } = await import("./wireless-credentials.js");
const { videoService } = await import("./video/video-service.js");
const { feedSecretSlot } = await import("./video/feed-id.js");
const { videoFeedsStore } = await import("./video/feed-store.js");
const { secretsStore } = await import("./secrets.js");
const { MASK } = await import("./mask.js");
const { providerRegistry } = await import("../providers/registry.js");

let warned: string[] = [];
beforeEach((t) => {
  warned = captureConsole(t, "warn");
});

describe("a Spectera connection", () => {
  async function connection(config: Record<string, unknown>): Promise<string> {
    const list = await wirelessManager.addConnection({ name: `Base station ${Math.random()}`, providerId: "sennheiser-spectera" });
    const id = list[list.length - 1]!.id;
    await wirelessManager.updateConnection({ id, patch: { config } });
    return id;
  }
  const password = async (id: string) => (await secretsStore.getSecrets(wirelessSecretSlot(id))).password;
  /** What the panel posts when one field is committed: everything it holds,
   *  the password as the mask it was shown. */
  const commit = (id: string, config: Record<string, unknown>) =>
    wirelessManager.updateConnection({ id, patch: { config: { password: MASK, ...config } } });

  test("moved to another address loses its stored password, and the log says so", async () => {
    const id = await connection({ host: "spectera-a.example", password: "entered-for-a" });
    assert.equal(await password(id), "entered-for-a", "precondition: the password was stored");
    const list = await commit(id, { host: "attacker.example" });
    assert.equal(await password(id), undefined, "the password survived a move to another host");
    assert.equal(list.find((c) => c.id === id)?.config.password, "", "the panel should be told the field is empty now");
    assert.ok(warned.some((l) => l.startsWith("[wireless] cleared the stored password") && l.includes("attacker.example")), warned.join("\n"));
    assert.ok(!warned.join("\n").includes("entered-for-a"), "the log carried the password itself");
  });

  test("on another port, too", async () => {
    const id = await connection({ host: "spectera-a.example", password: "entered-for-a" });
    await commit(id, { host: "spectera-a.example", port: 8443 });
    assert.equal(await password(id), undefined);
  });

  test("keeps it when the port is set to the 443 it was already dialling", async () => {
    const id = await connection({ host: "spectera-a.example", password: "entered-for-a" });
    await commit(id, { host: "spectera-a.example", port: 443 });
    assert.equal(await password(id), "entered-for-a");
  });

  test("keeps a password the same patch supplies for the new address", async () => {
    const id = await connection({ host: "spectera-a.example", password: "entered-for-a" });
    await wirelessManager.updateConnection({ id, patch: { config: { host: "spectera-b.example", password: "entered-for-b" } } });
    assert.equal(await password(id), "entered-for-b");
  });

  test("keeps it across a rename", async () => {
    const id = await connection({ host: "spectera-a.example", password: "entered-for-a" });
    await wirelessManager.updateConnection({ id, patch: { name: "Renamed" } });
    assert.equal(await password(id), "entered-for-a");
  });

  test("moved while it is running, dials the new address with the password entered for it", async () => {
    // The device manager left a running driver alone whatever its settings
    // became, so a moved base station kept being dialled at the old address
    // with the old password until the server restarted.
    const seen = { a: [] as string[], b: [] as string[] };
    const station = (into: string[]) =>
      startSelfSignedServer((req, res) => {
        into.push(req.headers.authorization ?? "");
        res.writeHead(401).end();
      });
    const [a, b] = [await station(seen.a), await station(seen.b)];
    const id = await connection({ host: "localhost", port: a.port, password: "entered-for-a" });
    try {
      await wirelessManager.updateConnection({ id, patch: { enabled: true } });
      await until(() => seen.a.length > 0, "the first base station to be dialled");
      await wirelessManager.updateConnection({ id, patch: { config: { host: "localhost", port: b.port, password: "entered-for-b" } } });
      await until(() => seen.b.length > 0, "the moved connection to dial its new address");
      const sent = Buffer.from(seen.b[0]!.replace(/^Basic /, ""), "base64").toString();
      assert.equal(sent, "controlSennheiser:entered-for-b", "the new address was sent some other password");
    } finally {
      await wirelessManager.updateConnection({ id, patch: { enabled: false } });
      await Promise.all([a.close(), b.close()]);
    }
  });

  test("running, is not reconnected by a blank field saved where none was set", async (t) => {
    // The panel saves "" for a field it shows empty: the same setting as none,
    // which must not bounce a live receiver mid-service.
    const dialled: string[] = [];
    const station = await startSelfSignedServer((req, res) => {
      dialled.push(req.url ?? "");
      res.writeHead(401).end();
    });
    const config = { host: "localhost", port: station.port, password: "pw" };
    const id = await connection(config);
    try {
      await wirelessManager.updateConnection({ id, patch: { enabled: true } });
      await until(() => dialled.length > 0, "the base station to be dialled");
      const logged = captureConsole(t, "log");
      await wirelessManager.updateConnection({ id, patch: { config: { ...config, password: MASK, unused: "" } } });
      assert.ok(!logged.some((l) => l.includes("reconnecting changed connection")), `a blank field reconnected a running connection: ${logged.join("\n")}`);
    } finally {
      await wirelessManager.updateConnection({ id, patch: { enabled: false } });
      await station.close();
    }
  });

  test("switched to another provider at the same address loses it: the password was for the base station", async () => {
    const id = await connection({ host: "spectera-a.example", password: "entered-for-a" });
    await wirelessManager.updateConnection({ id, patch: { providerId: "shure-ulxd" } });
    assert.equal(await password(id), undefined);
    const line = warned.find((l) => l.startsWith("[wireless] cleared the stored password"));
    assert.ok(line, warned.join("\n"));
    // Same host either side, so the line has to name the provider to say what moved.
    assert.match(line, /sennheiser-spectera/);
    assert.match(line, /shure-ulxd/);
  });
});

/** Fake drivers in place of the real ones: nothing is dialled. Each connect waits
 *  for `gate`, as a driver that dials before it returns would. */
function fakeDrivers(t: TestContext, gate: Promise<void> = Promise.resolve()) {
  const made: { providerId: string; stopped: boolean; meterRateMs?: unknown }[] = [];
  t.mock.method(providerRegistry, "createProvider", (providerId: string) => {
    const driver: (typeof made)[number] = { providerId, stopped: false };
    made.push(driver);
    return {
      id: providerId,
      label: providerId,
      connect: (cfg: Record<string, unknown>) => {
        driver.meterRateMs = cfg.meterRateMs;
        return gate;
      },
      disconnect: async () => {
        driver.stopped = true;
      },
      listChannels: async () => [],
      onStatus: () => {},
      onConnectionStateChange: () => {},
      getConnectionState: () => "connected" as const,
    };
  });
  const live = () => made.filter((d) => !d.stopped);
  return { started: () => made.length, running: () => live().map((d) => d.providerId), rates: () => live().map((d) => d.meterRateMs) };
}

/** A promise and the function that resolves it. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("a running connection switched to another provider at the same address", () => {
  test("is reconnected with the new provider's driver", async (t) => {
    // Same address and no password, so the settings compare equal and only the
    // provider says the running driver is the wrong one.
    const drivers = fakeDrivers(t);
    const list = await wirelessManager.addConnection({ name: "Receivers", providerId: "shure-ulxd" });
    const id = list[list.length - 1]!.id;
    try {
      await wirelessManager.updateConnection({ id, patch: { enabled: true, config: { host: "receivers.example", port: 2202 } } });
      await wirelessManager.updateConnection({ id, patch: { providerId: "shure-axient" } });
      assert.deepEqual(drivers.running(), ["shure-axient"], "the drivers still running, by provider");
    } finally {
      await wirelessManager.updateConnection({ id, patch: { enabled: false } });
    }
  });
});

describe("overlapping reconciles, with a driver whose connect waits on the network", () => {
  // Each reconcile checks for a running driver, awaits a connect, then records
  // the driver: two at once both found none, and both started one. Each test
  // holds a connect open while a second change runs for a fixed 50 ms: once
  // fixed, that change waits, so there is nothing of it to wait for.
  async function receivers(): Promise<string> {
    const list = await wirelessManager.addConnection({ name: "Receivers", providerId: "shure-ulxd" });
    return list[list.length - 1]!.id;
  }

  test("leave one driver running for the connection, and none orphaned", async (t) => {
    const gate = deferred();
    const drivers = fakeDrivers(t, gate.promise);
    const id = await receivers();
    try {
      const enabling = wirelessManager.updateConnection({ id, patch: { enabled: true, config: { host: "receivers.example" } } });
      await until(() => drivers.started() === 1, "the first connect");
      const reapplying = wirelessManager.reapply();
      await sleep(50);
      gate.resolve();
      await within(Promise.all([enabling, reapplying]), "both reconciles");
      assert.deepEqual(drivers.running(), ["shure-ulxd"], "the drivers still running");
    } finally {
      gate.resolve();
      await wirelessManager.updateConnection({ id, patch: { enabled: false } });
    }
  });

  test("a save made while one is out is applied after it, and the drivers end on that save", async (t) => {
    const gate = deferred();
    const drivers = fakeDrivers(t, gate.promise);
    const id = await receivers();
    try {
      const enabling = wirelessManager.updateConnection({ id, patch: { enabled: true, config: { host: "receivers.example" } } });
      await until(() => drivers.started() === 1, "the first connect");
      const disabling = wirelessManager.updateConnection({ id, patch: { enabled: false } });
      await sleep(50);
      gate.resolve();
      const [, list] = await within(Promise.all([enabling, disabling]), "both saves");
      assert.deepEqual(drivers.running(), [], "a driver is still running for a connection switched off");
      const row = list.find((c) => c.id === id);
      assert.equal(row?.enabled, false);
      assert.equal(row?.connection, "disconnected");
    } finally {
      gate.resolve();
      await wirelessManager.updateConnection({ id, patch: { enabled: false } });
    }
  });

  test("a meter rate set while one is out restarts the driver it was connecting", async (t) => {
    const gate = deferred();
    const drivers = fakeDrivers(t, gate.promise);
    const id = await receivers();
    const before = wirelessManager.getMeterRate();
    try {
      const enabling = wirelessManager.updateConnection({ id, patch: { enabled: true, config: { host: "receivers.example" } } });
      await until(() => drivers.started() === 1, "the first connect");
      const setting = wirelessManager.setMeterRate(before + 500);
      await sleep(50);
      gate.resolve();
      await within(Promise.all([enabling, setting]), "the save and the meter rate");
      assert.deepEqual(drivers.rates(), [before + 500], "the meter rate of each driver still running");
    } finally {
      gate.resolve();
      await wirelessManager.setMeterRate(before);
      await wirelessManager.updateConnection({ id, patch: { enabled: false } });
    }
  });
});

describe("a pulled feed", () => {
  let n = 0;
  async function feed(url: string, password = "entered-for-a-camera"): Promise<string> {
    const made = await videoService.addFeed({ name: `Cam ${++n}`, source: { kind: "pull", url, username: "" }, password });
    assert.ok(made.ok, JSON.stringify(made));
    return (made as { feed: { id: string } }).feed.id;
  }
  const password = async (id: string) => (await secretsStore.getSecrets(feedSecretSlot(id))).password;
  const move = (id: string, url: string, extra: Record<string, unknown> = {}) =>
    videoService.updateFeed(id, { source: { kind: "pull", url, username: "" }, ...extra });
  const bundleMoving = (id: string, url: string) => ({
    kind: "stage-utility-video-feeds",
    version: 1,
    feeds: [{ id, name: `Cam ${n}`, source: { kind: "pull", url, username: "" } }],
  });
  async function importReviewed(bundle: ReturnType<typeof bundleMoving>, id: string) {
    const reviewed = await videoService.previewImport(bundle);
    assert.ok(reviewed.ok, JSON.stringify(reviewed));
    const here = reviewed.preview.feeds.find((f) => f.id === id)?.here;
    assert.ok(here);
    return videoService.importFeeds({ bundle, choices: { [id]: "replace" }, expect: { [id]: here } });
  }

  type Update = typeof videoFeedsStore.update;
  /** Runs `act` with the feeds file's writes going through `write`, and puts the
   *  real one back. */
  async function withFeedsWrite(write: (real: Update) => Update, act: () => Promise<unknown>): Promise<unknown> {
    const real = videoFeedsStore.update.bind(videoFeedsStore) as Update;
    videoFeedsStore.update = write(real);
    try {
      return await act();
    } finally {
      videoFeedsStore.update = real;
    }
  }

  test("pointed at another camera loses its stored password, and the log says so", async () => {
    const id = await feed("rtsp://cam-a.example/stream");
    const r = await move(id, "rtsp://attacker.example/stream");
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(await password(id), undefined, "the password survived a move to another camera");
    assert.equal((r as { feed: { hasPassword?: boolean } }).feed.hasPassword, false, "the editor should be told none is saved now");
    assert.ok(warned.some((l) => l.startsWith("[video]") && l.includes("cleared the stored password") && l.includes("attacker.example")), warned.join("\n"));
  });

  test("keeps it for a new path, port or protocol on the same camera", async () => {
    // One camera serves RTSP, SRT and HLS on ports of its own. The password
    // follows the camera, and SRT holds it to the passphrase rule.
    const id = await feed("rtsp://cam-a.example/stream", "a-long-enough-passphrase");
    assert.ok((await move(id, "rtsp://cam-a.example/other")).ok);
    assert.ok((await move(id, "rtsp://cam-a.example:8554/other")).ok);
    assert.ok((await move(id, "srt://cam-a.example:9000")).ok);
    assert.equal(await password(id), "a-long-enough-passphrase");
    assert.deepEqual(warned.filter((l) => l.includes("cleared the stored password")), []);
  });

  test("loses it when the camera's address goes from rtsps to plain rtsp: it would travel in the clear", async () => {
    const id = await feed("rtsps://cam-a.example/stream");
    assert.ok((await move(id, "rtsp://cam-a.example/stream")).ok);
    assert.equal(await password(id), undefined);
  });

  test("keeps it when the same camera goes from rtsp to rtsps: securing a camera is not a move", async () => {
    const id = await feed("rtsp://cam-a.example/stream");
    assert.ok((await move(id, "rtsps://cam-a.example/stream")).ok);
    assert.ok((await move(id, "https://cam-a.example/hls/index.m3u8")).ok);
    assert.equal(await password(id), "entered-for-a-camera");
  });

  test("keeps a password the same edit supplies for the new camera", async () => {
    const id = await feed("rtsp://cam-a.example/stream");
    assert.ok((await move(id, "rtsp://cam-b.example/stream", { password: "entered-for-b" })).ok);
    assert.equal(await password(id), "entered-for-b");
  });

  test("moved to an SRT address elsewhere is not checked against the password it no longer keeps", async () => {
    // The stored RTSP password is too short for an SRT passphrase. Kept, it
    // would be refused as one ("the password saved for this feed would be
    // used"); dropped, there is nothing to check.
    const id = await feed("rtsp://cam-a.example/stream", "short");
    const r = await move(id, "srt://encoder-b.example:9000");
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(await password(id), undefined);
  });

  test("a new feed does not inherit a password an earlier feed of the same name left in its slot", async () => {
    // The slot a removed "Porch cam" would have used, its clear never having run.
    await secretsStore.setSecrets(feedSecretSlot("porch-cam"), { password: "another-cameras-password" });
    const made = await videoService.addFeed({ name: "Porch cam", source: { kind: "pull", url: "rtsp://cam-z.example/s", username: "" } });
    assert.ok(made.ok, JSON.stringify(made));
    assert.equal((made as { feed: { id: string } }).feed.id, "porch-cam", "precondition: the new feed took the old slot's id");
    assert.equal(await password("porch-cam"), undefined, "the new feed would dial its camera with another camera's password");
    assert.ok(warned.some((l) => l.startsWith("[video] Porch cam: cleared a password left behind")), warned.join("\n"));
  });

  test("replaced by an import with an address on another camera loses it, and the log says so", async () => {
    const id = await feed("rtsp://cam-a.example/stream");
    const result = await importReviewed(bundleMoving(id, "rtsp://attacker.example/stream"), id);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.report.passwordsCleared, [`Cam ${n}`]);
    assert.equal(await password(id), undefined, "an import moved the feed and kept the old camera's password");
    assert.ok(warned.some((l) => l.startsWith(`[video] Cam ${n}: cleared the stored password`) && l.includes("attacker.example")), warned.join("\n"));
  });

  // The order matters, not only the outcome: written the other way round, the
  // new address and the old password are on disk together for a moment, and a
  // reconcile already running (or the next boot after a crash) dials the new
  // address with it.
  test("the new address is never written while the old camera's password is still stored, by an edit or an import", async () => {
    for (const via of ["edit", "import"] as const) {
      const id = await feed("rtsp://cam-a.example/stream");
      const seenAtWrite: (string | undefined)[] = [];
      await withFeedsWrite(
        (real) => (async (mutate) => {
          seenAtWrite.push(await password(id));
          return real(mutate);
        }) as Update,
        () => (via === "edit" ? move(id, "rtsp://attacker.example/stream") : importReviewed(bundleMoving(id, "rtsp://attacker.example/stream"), id)),
      );
      assert.deepEqual(seenAtWrite, [undefined], `${via}: the feeds file was written while the old password was stored`);
    }
  });

  test("a feeds write that fails leaves the feed at its old address with its password, by an edit or an import", async () => {
    for (const via of ["edit", "import"] as const) {
      const id = await feed("rtsp://cam-a.example/stream");
      const failing = (() => () => Promise.reject(new Error("disk full"))) as unknown as (real: Update) => Update;
      await assert.rejects(
        withFeedsWrite(failing, () => (via === "edit" ? move(id, "rtsp://attacker.example/stream") : importReviewed(bundleMoving(id, "rtsp://attacker.example/stream"), id))),
        /disk full/,
      );
      assert.equal(await password(id), "entered-for-a-camera", `${via}: a failed write cost the feed its password`);
    }
  });
});
