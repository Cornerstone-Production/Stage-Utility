// A Spectera base station's API password and a pulled camera's password go only
// to the address they were entered for.
//
// Both editors send an unchanged password back as "unchanged" (the wireless
// panel as the mask, the feed editor by leaving it out), and that kept the
// stored value whatever else the save changed. So a patch that moved the address
// handed the password to whatever answered at the new one, on the next dial.
// The same holds for the certificate a Spectera connection remembers: it was the
// old address's, so a move forgets it.
//
// Driven through wirelessManager.updateConnection and videoService.updateFeed
// and importFeeds, the bodies of their routes. Connections stay disabled and no
// relay is attached, so nothing is dialled, apart from the enabled Spectera
// cases, which dial loopback HTTPS servers on certificates made for the run, and
// the provider switch and the overlapping reconciles, which run fake drivers. The
// import's ordinary cases are driven through its route in
// video-transfer-routes.test.ts.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { beforeEach, describe, mock, test, type TestContext } from "node:test";
import type { Failure } from "../types/devices.js";
import type { ConnectionState } from "../types/integrations.js";
import { recordConsole } from "./fixtures/console-record.js";
import { makeCertificate, startSelfSignedServer } from "./fixtures/self-signed-page.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { sleep, until, within } from "./fixtures/within.js";
import { certificateFromPem } from "../providers/wireless/tls-certificate.js";

const TMP = tempDataDir("stage-device-credential-moves-", { home: true });

// A connection saved with a remembered certificate, and a fingerprint beside it
// that is not that certificate's: what a hand-edited file or a crafted backup
// could hold. Written before the manager first loads.
const SEEDED = makeCertificate();
const TRUSTED_AT = "2026-09-14T10:00:00.000Z";
const FORGED_SHA = Array.from({ length: 32 }, () => "AA").join(":");
await fs.writeFile(
  path.join(TMP, "wireless-connections.json"),
  JSON.stringify([
    {
      id: "seeded",
      name: "Seeded base",
      providerId: "sennheiser-spectera",
      enabled: false,
      config: { host: "seeded.example" },
      tlsPin: { certPem: SEEDED.cert, trustedAt: TRUSTED_AT, certSha256: FORGED_SHA, spkiSha256: "forged" },
    },
    {
      id: "unreadable",
      name: "Unreadable base",
      providerId: "sennheiser-spectera",
      enabled: false,
      config: { host: "unreadable.example" },
      tlsPin: { certPem: "-----BEGIN CERTIFICATE-----\ndamaged\n-----END CERTIFICATE-----", trustedAt: TRUSTED_AT },
    },
  ]),
);

const { wirelessManager } = await import("./wireless-manager.js");
const { integrationRoutes } = await import("./routes/integration-routes.js");
const { callRoute } = await import("./routes/route-harness.js");
await wirelessManager.init();
const { wirelessSecretSlot } = await import("./wireless-credentials.js");
const { videoService } = await import("./video/video-service.js");
const { feedSecretSlot } = await import("./video/feed-id.js");
const { videoFeedsStore } = await import("./video/feed-store.js");
const { secretsStore } = await import("./secrets.js");
const { MASK } = await import("./mask.js");
const { providerRegistry } = await import("../providers/registry.js");

let said: ReturnType<typeof recordConsole>;
/** What the code under test has warned so far. */
const warned = () => said.text("warn");
beforeEach((t) => {
  said = recordConsole(t);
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
    assert.ok(warned().some((l) => l.startsWith("[wireless] cleared the stored password") && l.includes("attacker.example")), warned().join("\n"));
    // Every line at every level, from the start of the test: the password is in none.
    assert.ok(!said.text().join("\n").includes("entered-for-a"), "the log carried the password itself");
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

  test("running, is not reconnected by a blank field saved where none was set", async () => {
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
      said.lines.length = 0;
      await wirelessManager.updateConnection({ id, patch: { config: { ...config, password: MASK, unused: "" } } });
      // A check that something was not said: every level, where the old capture read only log.
      const logged = said.text();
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
    const line = warned().find((l) => l.startsWith("[wireless] cleared the stored password"));
    assert.ok(line, warned().join("\n"));
    // Same host either side, so the line has to name the provider to say what moved.
    assert.match(line, /sennheiser-spectera/);
    assert.match(line, /shure-ulxd/);
  });
});

/** Fake drivers in place of the real ones: nothing is dialled. Each connect waits
 *  for `gate`, as a driver that dials before it returns would. */
function fakeDrivers(t: TestContext, gate: Promise<void> = Promise.resolve()) {
  const made: { providerId: string; stopped: boolean; meterRateMs?: unknown; emit?: (state: ConnectionState, failure: Failure | null) => void }[] = [];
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
      onConnectionStateChange: (cb: (state: ConnectionState, failure: Failure | null) => void) => {
        driver.emit = cb;
      },
      getConnectionState: () => "connected" as const,
      getConnectionFailure: () => null,
    };
  });
  const live = () => made.filter((d) => !d.stopped);
  return { emit: (state: ConnectionState, failure: Failure | null) => made[made.length - 1]!.emit!(state, failure), started: () => made.length, running: () => live().map((d) => d.providerId), rates: () => live().map((d) => d.meterRateMs) };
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

const FAILURE: Failure = { cause: "API password refused", detail: "The base station refused the API password · check it under Wireless Gear" };

describe("a running driver that fails on its own", () => {
  test("puts its sentence on the connection, and takes it off when it recovers", async (t) => {
    const drivers = fakeDrivers(t);
    const list = await wirelessManager.addConnection({ name: "Base station", providerId: "sennheiser-spectera" });
    const id = list[list.length - 1]!.id;
    const row = () => wirelessManager.listConnections().find((c) => c.id === id);
    try {
      await wirelessManager.updateConnection({ id, patch: { enabled: true, config: { host: "base.example" } } });
      drivers.emit("error", FAILURE);
      assert.equal(row()?.connection, "error");
      assert.equal(row()?.message, FAILURE.detail, "the card would say a bare Error");
      assert.equal(row()?.cause, FAILURE.cause);
      drivers.emit("connected", null);
      assert.equal(row()?.message, null, "the sentence outlived the failure");
      assert.equal(row()?.cause, null, "the cause outlived the failure");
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
      const renaming = wirelessManager.updateConnection({ id, patch: { name: "Receivers, renamed" } });
      await sleep(50);
      gate.resolve();
      await within(Promise.all([enabling, renaming]), "both reconciles");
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
    assert.ok(warned().some((l) => l.startsWith("[video]") && l.includes("cleared the stored password") && l.includes("attacker.example")), warned().join("\n"));
  });

  test("keeps it for a new path, port or protocol on the same camera", async () => {
    // One camera serves RTSP, SRT and HLS on ports of its own. The password
    // follows the camera, and SRT holds it to the passphrase rule.
    const id = await feed("rtsp://cam-a.example/stream", "a-long-enough-passphrase");
    assert.ok((await move(id, "rtsp://cam-a.example/other")).ok);
    assert.ok((await move(id, "rtsp://cam-a.example:8554/other")).ok);
    assert.ok((await move(id, "srt://cam-a.example:9000")).ok);
    assert.equal(await password(id), "a-long-enough-passphrase");
    assert.deepEqual(warned().filter((l) => l.includes("cleared the stored password")), []);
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
    assert.ok(warned().some((l) => l.startsWith("[video] Porch cam: cleared a password left behind")), warned().join("\n"));
  });

  test("replaced by an import with an address on another camera loses it, and the log says so", async () => {
    const id = await feed("rtsp://cam-a.example/stream");
    const result = await importReviewed(bundleMoving(id, "rtsp://attacker.example/stream"), id);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.report.passwordsCleared, [`Cam ${n}`]);
    assert.equal(await password(id), undefined, "an import moved the feed and kept the old camera's password");
    assert.ok(warned().some((l) => l.startsWith(`[video] Cam ${n}: cleared the stored password`) && l.includes("attacker.example")), warned().join("\n"));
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

describe("a Spectera connection's remembered certificate", () => {
  const sha = (pem: string) => certificateFromPem(pem).certSha256;
  const listed = (id: string) => wirelessManager.listConnections().find((c) => c.id === id);
  const onDisk = async (id: string) =>
    (JSON.parse(await fs.readFile(path.join(TMP, "wireless-connections.json"), "utf8")) as { id: string; tlsPin?: Record<string, string> }[]).find((c) => c.id === id);
  /** A Spectera connection that remembers `pem`, as one the driver reported. */
  async function pinnedConnection(pem: string): Promise<string> {
    const list = await wirelessManager.addConnection({ name: `Pinned ${Math.random()}`, providerId: "sennheiser-spectera" });
    const id = list[list.length - 1]!.id;
    await wirelessManager.updateConnection({ id, patch: { config: { host: "spectera-a.example", password: "entered-for-a" } } });
    const c = certificateFromPem(pem);
    const report = wirelessManager as unknown as { onCertificate(id: string, e: unknown, from: unknown): Promise<void> };
    const from = { providerId: "sennheiser-spectera", config: { host: "spectera-a.example", password: "entered-for-a" } };
    await report.onCertificate(id, { pin: { certPem: c.pem, certSha256: c.certSha256, spkiSha256: c.spkiSha256, trustedAt: TRUSTED_AT } }, from);
    assert.equal(listed(id)?.certificate?.sha256, c.certSha256, "precondition: the certificate was remembered");
    return id;
  }

  test("one that cannot be read is kept as it is on disk, and shown as nothing remembered", async () => {
    // Dropped, the next save would write the file without it and the next
    // connection would trust whatever answered. Kept, the driver refuses to send
    // the password until the operator trusts what is presented.
    assert.equal(listed("unreadable")?.certificate, null);
    await wirelessManager.updateConnection({ id: "unreadable", patch: { name: "Unreadable base renamed" } });
    assert.match(String((await onDisk("unreadable"))?.tlsPin?.certPem), /damaged/, "a save dropped the unreadable certificate, so the next connection would trust anything");
  });

  test("loads with its fingerprint worked out from the certificate, never the one stored beside it", () => {
    assert.deepEqual(listed("seeded")?.certificate, { sha256: sha(SEEDED.cert), trustedAt: TRUSTED_AT });
  });

  test("goes to the panel as its fingerprint and date: never the certificate, its key's hash or the pin", async () => {
    const shure = (await wirelessManager.addConnection({ name: "Handhelds", providerId: "shure-ulxd" })).at(-1)!;
    const unpinned = (await wirelessManager.addConnection({ name: "New base", providerId: "sennheiser-spectera" })).at(-1)!;
    const all = JSON.stringify(wirelessManager.listConnections());
    for (const leak of ["BEGIN CERTIFICATE", "tlsPin", "spkiSha256", "certPem"]) assert.ok(!all.includes(leak), `the list carries ${leak}`);
    assert.equal(listed(unpinned.id)?.certificate, null, "a Spectera connection with none remembered should say null");
    assert.ok(!Object.hasOwn(listed(shure.id)!, "certificate"), "a provider that remembers no certificate should carry no certificate field");
  });

  for (const [what, patch] of [
    ["host", { config: { host: "elsewhere.example", password: MASK } }],
    ["port", { config: { host: "spectera-a.example", port: 8443, password: MASK } }],
    ["provider", { providerId: "shure-ulxd" }],
  ] as const) {
    test(`is forgotten when the ${what} changes, after the save, and the log says so`, async () => {
      const id = await pinnedConnection(SEEDED.cert);
      const name = listed(id)!.name;
      await wirelessManager.updateConnection({ id, patch });
      assert.equal(listed(id)?.certificate ?? null, null, `a ${what} change kept the old address's certificate`);
      assert.equal((await onDisk(id))?.tlsPin, undefined, "the file still holds the forgotten certificate");
      assert.ok(warned().includes(`[spectera] ${name}: address or provider changed; remembered certificate forgotten`), warned().join("\n"));
    });
  }

  test("is kept across a rename and an unchanged address", async () => {
    const id = await pinnedConnection(SEEDED.cert);
    await wirelessManager.updateConnection({ id, patch: { name: "Renamed base" } });
    await wirelessManager.updateConnection({ id, patch: { config: { host: "spectera-a.example", password: MASK } } });
    assert.equal(listed(id)?.certificate?.sha256, sha(SEEDED.cert));
    assert.deepEqual(await onDisk(id).then((c) => c?.tlsPin), { certPem: certificateFromPem(SEEDED.cert).pem, trustedAt: TRUSTED_AT });
  });

  test("cannot be written by a request, at the top of the patch or inside its config", async () => {
    const id = await pinnedConnection(SEEDED.cert);
    const other = makeCertificate().cert;
    const out = await callRoute(integrationRoutes, `/api/wireless/connections/${id}`, {
      method: "PATCH",
      body: { patch: { name: "Patched base", tlsPin: { certPem: other, trustedAt: TRUSTED_AT } } },
    });
    assert.equal(out.status, 200, out.body);
    assert.equal(listed(id)?.certificate?.sha256, sha(SEEDED.cert), "a request replaced the remembered certificate");
  });

  describe("trusted by the operator in place of another", () => {
    /** An enabled connection that remembered `first`, against a station that can swap certificates. */
    async function live(first = makeCertificate()) {
      const station = await startSelfSignedServer((_req, res) => res.writeHead(401).end(), first);
      const id = (await wirelessManager.addConnection({ name: `Trusted ${Math.random()}`, providerId: "sennheiser-spectera" })).at(-1)!.id;
      await wirelessManager.updateConnection({ id, patch: { enabled: true, config: { host: "localhost", port: station.port, password: "pw" } } });
      await until(() => listed(id)?.certificate?.sha256 === sha(first.cert), "the first certificate to be remembered");
      const trust = (sha256: string) => callRoute(integrationRoutes, `/api/wireless/connections/${id}/trust-certificate`, { method: "POST", body: { sha256 } });
      const stop = async () => {
        await wirelessManager.updateConnection({ id, patch: { enabled: false } });
        await station.close();
      };
      return { id, station, trust, stop, first };
    }

    test("the one presented is remembered, dated now, and the stream goes to it", async () => {
      const { id, station, trust, stop } = await live();
      try {
        const reset = makeCertificate();
        station.present(reset);
        const before = Date.now();
        const from = station.requests.length;
        const out = await trust(sha(reset.cert));
        assert.equal(out.status, 200, out.body);
        assert.equal(listed(id)?.certificate?.sha256, sha(reset.cert), "the trusted certificate was not remembered");
        assert.ok(Date.parse(listed(id)!.certificate!.trustedAt) >= before - 1000, "the trust kept the old certificate's date");
        assert.equal(listed(id)?.certificateChange ?? null, null);
        await until(() => station.requests.slice(from).some((r) => r.authorization !== null), "the stream to reconnect to the trusted certificate");
      } finally {
        await stop();
      }
    });

    test("one whose save fails is reported as not saved", async () => {
      const { station, trust, stop } = await live();
      const failing = mock.method(secretsStore, "setManySecrets", async () => {
        throw new Error("disk full");
      });
      try {
        const reset = makeCertificate();
        station.present(reset);
        const out = await trust(sha(reset.cert));
        assert.equal(out.status, 409, `a trust whose save failed was reported as done: ${out.body}`);
        assert.match(String((out.json as { error: string }).error), /could not be saved.*disk full/);
      } finally {
        failing.mock.restore();
        await stop();
      }
    });

    test("one that is no longer the certificate presented is refused, nothing changes, and the panel is shown the newer one", async () => {
      const { id, station, trust, stop, first } = await live();
      try {
        const shown = makeCertificate();
        const now = makeCertificate();
        station.present(now);
        const out = await trust(sha(shown.cert));
        assert.equal(out.status, 409, `a trust of a certificate no longer presented went through: ${out.body}`);
        assert.match(String((out.json as { error: string }).error), /now showing a different certificate/);
        assert.equal(listed(id)?.certificate?.sha256, sha(first.cert), "a refused trust changed the remembered certificate");
        assert.equal(listed(id)?.certificateChange?.presentedSha256, sha(now.cert), "the panel would still show the certificate the operator saw");
      } finally {
        await stop();
      }
    });
  });

  /** A base station that streams: a session, then nothing, held open. */
  const streaming = (pair = makeCertificate()) =>
    startSelfSignedServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/ssc/state/subscriptions") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ sessionUUID: "s" })}\n\n`);
        return;
      }
      res.writeHead(200).end("{}");
    }, pair);

  test("a slow save of the certificate does not put back the state the connection had when it began", async () => {
    // The pin's save replaced the row with a copy made before it, so a state
    // reported while the save was out (connected, on a slow SD card) was lost
    // and the panel read "connecting" for ever.
    const station = await streaming();
    const id = (await wirelessManager.addConnection({ name: `Slow ${Math.random()}`, providerId: "sennheiser-spectera" })).at(-1)!.id;
    await wirelessManager.updateConnection({ id, patch: { config: { host: "localhost", port: station.port, password: "pw" } } });
    const real = secretsStore.setManySecrets.bind(secretsStore);
    const slow = mock.method(secretsStore, "setManySecrets", async (...args: Parameters<typeof real>) => {
      await new Promise((r) => setTimeout(r, 300));
      return real(...args);
    });
    try {
      await wirelessManager.updateConnection({ id, patch: { enabled: true } });
      await until(() => listed(id)?.certificate != null, "the certificate to be saved");
      assert.equal(listed(id)?.connection, "connected", "the certificate's save put back a state from before it");
    } finally {
      slow.mock.restore();
      await wirelessManager.updateConnection({ id, patch: { enabled: false } });
      await station.close();
    }
  });

  test("one read at the old address is not remembered for the new one", async () => {
    // A read finishing while a move is saved: its certificate is the old
    // address's, and must not become the moved connection's.
    const id = (await wirelessManager.addConnection({ name: `Moved ${Math.random()}`, providerId: "sennheiser-spectera" })).at(-1)!.id;
    const oldConfig = { host: "spectera-a.example", password: "entered-for-a" };
    await wirelessManager.updateConnection({ id, patch: { config: oldConfig } });
    await wirelessManager.updateConnection({ id, patch: { config: { host: "spectera-b.example", password: MASK } } });
    const c = certificateFromPem(SEEDED.cert);
    const report = wirelessManager as unknown as { onCertificate(id: string, e: unknown, from: unknown): Promise<void> };
    await report.onCertificate(id, { pin: { certPem: c.pem, certSha256: c.certSha256, spkiSha256: c.spkiSha256, trustedAt: TRUSTED_AT } }, { providerId: "sennheiser-spectera", config: oldConfig });
    assert.equal(listed(id)?.certificate, null, "the old address's certificate was remembered for the new one");
    assert.ok(warned().some((l) => l.startsWith("[spectera]") && l.includes("read at spectera-a.example")), warned().join("\n"));
  });

  test("is remembered from the first connection and saved, without reconnecting it", async () => {
    const presented = makeCertificate();
    const station = await startSelfSignedServer((_req, res) => res.writeHead(401).end(), presented);
    const list = await wirelessManager.addConnection({ name: "Live base", providerId: "sennheiser-spectera" });
    const id = list[list.length - 1]!.id;
    said.lines.length = 0;
    try {
      // A `tlsPin` in config, as a crafted form could post: the driver must
      // never be handed it, or it would refuse the certificate presented.
      const decoy = { certPem: makeCertificate().cert, trustedAt: TRUSTED_AT };
      await wirelessManager.updateConnection({ id, patch: { enabled: true, config: { host: "localhost", port: station.port, password: "pw", tlsPin: decoy } } });
      await until(() => listed(id)?.certificate != null, "the first connection's certificate to be remembered");
      assert.equal(listed(id)?.certificate?.sha256, sha(presented.cert), "the remembered certificate is not the one presented");
      assert.deepEqual(Object.keys((await onDisk(id))?.tlsPin ?? {}).sort(), ["certPem", "trustedAt"], "the file should keep the certificate and its date only");
      const lines = said.text("log");
      assert.ok(lines.some((l) => l.startsWith("[spectera] localhost:") && l.includes("certificate remembered")), lines.join("\n"));
      // A check that something was not said: every level, where the old capture read only log.
      const everything = said.text();
      assert.ok(!everything.some((l) => l.includes("reconnecting changed connection")), `saving the certificate reconnected: ${everything.join("\n")}`);
    } finally {
      await wirelessManager.updateConnection({ id, patch: { enabled: false } });
      await station.close();
    }
  });
});
