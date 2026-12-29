// A config restore never sends a stored credential to an address it was not
// entered for.
//
// A snapshot carries addresses and no secrets: secrets.bin stays on the box. So
// a restore replaced the addresses while every stored credential stayed put, and
// the boot after it sent each to wherever the bundle said. A crafted bundle
// pointing OBS at another machine collected the OBS password. Driven through
// configSnapshot.apply, the body of POST /api/config/import, against stores
// seeded the way the app leaves them.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { makeCertificate, startSelfSignedServer } from "./fixtures/self-signed-page.js";
import { until } from "./fixtures/within.js";
import { certificateFromPem } from "../providers/wireless/tls-certificate.js";
import { failRenames, tearing } from "./fixtures/tear-writes.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-restore-credentials-", { home: true });

const { configSnapshot } = await import("./config-snapshot.js");
// A restore that lands holds its lock until the process exits; each test starts with none.
beforeEach(() => configSnapshot.resetRestoreLockForTests());

const { getUserDataPath } = await import("./app-paths.js");
const { secretsStore } = await import("./secrets.js");
const { settingsStore } = await import("./settings-store.js");
const { wirelessStore } = await import("./wireless-store.js");
const { wirelessSecretSlot } = await import("./wireless-credentials.js");
const { videoFeedsStore } = await import("./video/feed-store.js");
const { feedSecretSlot } = await import("./video/feed-id.js");
const { DEFAULT_VIDEO_PORTS } = await import("../types/video.js");
type ClearedCredential = import("./restore-credentials.js").ClearedCredential;
/** The reply's cleared credentials as `<reason>: <name>`, sorted. */
const byReason = (cleared: readonly ClearedCredential[]) => cleared.map((c) => `${c.reason}: ${c.name}`).sort();

const spectera = (id: string, host: string) => ({ id, name: `Base ${id}`, providerId: "sennheiser-spectera", enabled: false, config: { host } });
const pull = (id: string, url: string) => ({ id, name: `Feed ${id}`, source: { kind: "pull" as const, url, username: "" } });
const push = (id: string) => ({ id, name: `Feed ${id}`, source: { kind: "push" as const, protocol: "srt" as const } });

let said: ReturnType<typeof recordConsole>;
/** What the code under test has warned so far. */
const warned = () => said.text("warn");

beforeEach(async (t) => {
  said = recordConsole(t);
  await settingsStore.patchIntegrationConfig("obs", { host: "obs-a.example", port: 4455 });
  await settingsStore.patchIntegrationConfig("prodcom", { host: "prodcom-a.example", port: 8000 });
  await secretsStore.setManySecrets({
    obs: { password: "obs-password" },
    prodcom: { apiKey: "prodcom-key" },
    [wirelessSecretSlot("stays")]: { password: "stays-password" },
    [wirelessSecretSlot("moves")]: { password: "moves-password" },
    [wirelessSecretSlot("dropped")]: { password: "dropped-password" },
    [feedSecretSlot("cam-stays")]: { password: "cam-stays-password" },
    [feedSecretSlot("cam-moves")]: { password: "cam-moves-password" },
    [feedSecretSlot("cam-dropped")]: { password: "cam-dropped-password" },
    [feedSecretSlot("cam-becomes-push")]: { password: "camera-password" },
    [feedSecretSlot("pushed")]: { password: "publishPassword1" },
    // A slot with no feed behind it: nothing says where it was entered for.
    [feedSecretSlot("orphan")]: { password: "orphan-password" },
  });
  await wirelessStore.save([spectera("stays", "base-a.example"), spectera("moves", "base-b.example"), spectera("dropped", "base-c.example")]);
  await videoFeedsStore.save({
    feeds: [
      pull("cam-stays", "rtsp://cam-a.example/s"),
      pull("cam-moves", "rtsp://cam-b.example/s"),
      pull("cam-dropped", "rtsp://cam-c.example/s"),
      pull("cam-becomes-push", "rtsp://cam-d.example/s"),
      push("pushed"),
    ],
    ports: DEFAULT_VIDEO_PORTS,
  });
});

const snapshotOf = (files: Record<string, unknown>) => ({ kind: "stage-utility-config", version: 1, createdAt: "2026-10-20T00:00:00.000Z", files });
const has = async (slot: string) => Object.keys(await secretsStore.getSecrets(slot)).length > 0;

test("a restore clears each credential it would send somewhere new, and only those", async () => {
  await configSnapshot.apply(
    snapshotOf({
      "settings.json": {
        integrationConfigs: {
          obs: { host: "attacker.example", port: 4455 },
          prodcom: { host: "PRODCOM-A.example", port: 8000 },
        },
      },
      "wireless-connections.json": [spectera("stays", "base-a.example"), spectera("moves", "attacker.example")],
      "video-feeds.json": {
        feeds: [
          pull("cam-stays", "rtsp://cam-a.example:554/other-path"),
          pull("cam-moves", "rtsp://attacker.example/s"),
          push("cam-becomes-push"),
          push("pushed"),
          pull("orphan", "rtsp://cam-e.example/s"),
        ],
        ports: DEFAULT_VIDEO_PORTS,
      },
    }),
  );

  assert.equal(await has("obs"), false, "OBS's password survived a restore that moved OBS");
  assert.equal(await has("prodcom"), true, "a restore that left ProdCom where it was cleared its key");

  assert.equal(await has(wirelessSecretSlot("stays")), true);
  assert.equal(await has(wirelessSecretSlot("moves")), false, "a base station's password followed it to a new address");
  assert.equal(await has(wirelessSecretSlot("dropped")), false, "a connection the restore removes left its password behind");

  assert.equal(await has(feedSecretSlot("cam-stays")), true);
  assert.equal(await has(feedSecretSlot("cam-moves")), false, "a camera's password followed the feed to another camera");
  assert.equal(await has(feedSecretSlot("cam-dropped")), false, "a feed the restore removes left its password behind");
  assert.equal(await has(feedSecretSlot("cam-becomes-push")), false, "a camera's password would become a publish password");
  assert.equal(await has(feedSecretSlot("pushed")), true, "a push feed's own publish password was cleared");
  assert.equal(await has(feedSecretSlot("orphan")), false, "a slot nothing owned was handed to the feed the restore adds");

  const lines = warned().filter((l) => l.startsWith("[config-snapshot] cleared the stored credential"));
  // obs; the base station that moves and the one dropped; the camera that
  // moves, the one dropped, the one turned into a push feed, and the orphan.
  assert.equal(lines.length, 7, lines.join("\n"));
  assert.ok(lines.some((l) => l.includes("of OBS Studio") && l.includes("attacker.example")));
  for (const secret of ["obs-password", "moves-password", "cam-moves-password"]) {
    // Every line at every level, from the start of the test, not only the warnings above.
    assert.ok(!said.text().join("\n").includes(secret), "a log line carried a credential");
  }
});

test("a restore names each credential it cleared that can be entered again, and no value", async () => {
  const { restartResponse } = await import("./routes/system-routes.js");
  const report = { leftOut: [] as string[], credentialsCleared: [] as ClearedCredential[] };
  await configSnapshot.apply(
    snapshotOf({
      "settings.json": { integrationConfigs: { obs: { host: "attacker.example", port: 4455 }, prodcom: { host: "prodcom-a.example", port: 8000 } } },
      // "stays" becomes a receiver model with no password field; "dropped" is removed.
      "wireless-connections.json": [{ ...spectera("stays", "base-a.example"), providerId: "shure-ulxd" }, spectera("moves", "attacker.example")],
      "video-feeds.json": {
        feeds: [
          pull("cam-stays", "rtsp://cam-a.example/s"),
          pull("cam-moves", "rtsp://attacker.example/s"),
          push("cam-becomes-push"),
          push("pushed"),
          pull("orphan", "rtsp://cam-e.example/s"),
        ],
        ports: DEFAULT_VIDEO_PORTS,
      },
    }),
    { replacesOriginal: false, ...report },
  );
  // Removed (the base station and the camera dropped) or turned into another kind
  // (a receiver model with no password, a camera become a push feed): nowhere to
  // enter it again, so said on the log only.
  // Each moved, or (the orphan) given to a new pull feed: the normal reason.
  assert.deepEqual(byReason(report.credentialsCleared), [
    "moved: OBS Studio",
    'moved: Sennheiser Spectera connection "Base moves"',
    'moved: video feed "Feed cam-moves"',
    'moved: video feed "Feed orphan"',
  ]);
  const cleared = warned().filter((l) => l.startsWith("[config-snapshot] cleared the stored credential"));
  assert.equal(cleared.length, 8, `every clear is still on the log:\n${cleared.join("\n")}`);
  const reply = JSON.stringify(restartResponse(["settings.json"], { plan: null, job: null, failure: null }, report));
  for (const secret of ["obs-password", "stays-password", "moves-password", "dropped-password", "cam-moves-password", "cam-dropped-password", "camera-password", "orphan-password"]) {
    assert.ok(!reply.includes(secret), `the reply carried a credential: ${reply}`);
  }
  assert.deepEqual(JSON.parse(reply).credentialsCleared, report.credentialsCleared);
});

test("a restore that clears nothing an operator can enter adds nothing to the reply", async () => {
  const report = { leftOut: [] as string[], credentialsCleared: [] as ClearedCredential[] };
  await configSnapshot.apply(snapshotOf({ "wireless-connections.json": [spectera("stays", "base-a.example"), spectera("moves", "base-b.example")] }), { replacesOriginal: false, ...report });
  assert.equal(await has(wirelessSecretSlot("dropped")), false, "precondition: the dropped connection's password was cleared");
  assert.deepEqual(report.credentialsCleared, []);
});

test("a restore whose bundle leaves a store out leaves that store's credentials alone", async () => {
  await configSnapshot.apply(snapshotOf({ "settings.json": { integrationConfigs: { obs: { host: "obs-a.example", port: 4455 }, prodcom: { host: "prodcom-a.example", port: 8000 } } } }));
  for (const slot of ["obs", "prodcom", wirelessSecretSlot("moves"), wirelessSecretSlot("dropped"), feedSecretSlot("cam-moves"), feedSecretSlot("orphan")]) {
    assert.equal(await has(slot), true, `${slot} was cleared by a restore that did not touch it`);
  }
  assert.deepEqual(warned().filter((l) => l.includes("cleared the stored credential")), []);
});

test("a restore that keeps a base station's address but swaps the certificate it requires clears its password", async () => {
  // The certificate is what makes the address mean anything: a bundle that
  // kept it and pinned another would hand the password to whatever presents
  // the new one.
  const [remembered, swapped] = [makeCertificate().cert, makeCertificate().cert];
  const pinned = (id: string, host: string, certPem: string) => ({ ...spectera(id, host), tlsPin: { certPem, trustedAt: "2026-09-14T10:00:00.000Z" } });
  await wirelessStore.save([pinned("stays", "base-a.example", remembered), pinned("moves", "base-b.example", remembered), spectera("dropped", "base-c.example")]);
  const swapReport = { leftOut: [] as string[], credentialsCleared: [] as ClearedCredential[] };
  await configSnapshot.apply(
    snapshotOf({ "wireless-connections.json": [pinned("stays", "base-a.example", remembered), pinned("moves", "base-b.example", swapped)] }),
    { replacesOriginal: false, ...swapReport },
  );
  assert.deepEqual(byReason(swapReport.credentialsCleared), ['certificate: Sennheiser Spectera connection "Base moves"'], "a certificate swap's clear was not named, with its reason, to enter again");
  assert.equal(await has(wirelessSecretSlot("stays")), true, "a restore that left the certificate as it was cleared the password");
  assert.equal(await has(wirelessSecretSlot("moves")), false, "the password survived a restore that swapped the certificate it goes to");
  // A bundle with no certificate, as one taken before Stage Utility remembered
  // them is, says nothing about certificates: at the same address the box keeps
  // the one it remembers, and the password with it. After the restart the first restore's lands.
  configSnapshot.resetRestoreLockForTests();
  await configSnapshot.apply(snapshotOf({ "wireless-connections.json": [spectera("stays", "base-a.example")] }));
  assert.equal(await has(wirelessSecretSlot("stays")), true, "a restore from before certificates were remembered cleared the password");
  const written = JSON.parse(await fs.readFile(path.join(getUserDataPath(), "wireless-connections.json"), "utf8")) as { id: string; tlsPin?: { certPem: string } }[];
  assert.equal(written.find((c) => c.id === "stays")?.tlsPin?.certPem, remembered, "a restore from before certificates were remembered dropped the one this box remembers");
  const line = warned().find((l) => l.includes(`cleared the stored credential of Sennheiser Spectera connection "Base moves"`));
  assert.ok(line?.includes("(certificate key "), `the line should say the certificate's key is what moved: ${line}`);
});

test("a certificate remembered while a restore lands does not bring back a password the restore cleared", async () => {
  // A first connection, or a re-issue, reports a certificate at any moment. Its
  // save writes the whole wireless list and its credentials, so one landing
  // between the restore's clearing and its write put a cleared password back.
  const { wirelessManager } = await import("./wireless-manager.js");
  await wirelessManager.init();
  const c = certificateFromPem(makeCertificate().cert);
  const report = wirelessManager as unknown as { onCertificate(id: string, e: unknown, from: unknown): Promise<void> };
  const realSet = secretsStore.setManySecrets.bind(secretsStore);
  let reported = false;
  // The restore clears every slot it moves in one write.
  const clear = mock.method(secretsStore, "setManySecrets", async (entries: Record<string, Record<string, string>>) => {
    await realSet(entries);
    if (!Object.hasOwn(entries, wirelessSecretSlot("moves")) || reported) return;
    reported = true;
    await report.onCertificate("moves", { pin: { certPem: c.pem, certSha256: c.certSha256, spkiSha256: c.spkiSha256, trustedAt: "2026-11-30T10:00:00.000Z" } }, {
      providerId: "sennheiser-spectera",
      config: { host: "base-b.example" },
    });
  });
  try {
    await configSnapshot.apply(snapshotOf({ "wireless-connections.json": [spectera("stays", "base-a.example"), spectera("moves", "attacker.example")] }));
  } finally {
    clear.mock.restore();
  }
  assert.ok(reported, "precondition: the certificate was reported while the restore was landing");
  assert.equal(await has(wirelessSecretSlot("moves")), false, "a certificate saved mid-restore put back the password the restore cleared");
});

test("a restore that brings an earlier certificate for the same key keeps the password: trust is the key", async () => {
  const earlier = makeCertificate();
  const now = makeCertificate({ key: earlier.key });
  const pinned = (certPem: string) => ({ ...spectera("stays", "base-a.example"), tlsPin: { certPem, trustedAt: "2026-09-14T10:00:00.000Z" } });
  await wirelessStore.save([pinned(now.cert)]);
  await configSnapshot.apply(snapshotOf({ "wireless-connections.json": [pinned(earlier.cert)] }));
  assert.equal(await has(wirelessSecretSlot("stays")), true, "a backup from before a same-key re-issue cleared the password");
});

test("a restore with no certificate for a base station it moves does not carry this box's certificate to the new address", async () => {
  const remembered = makeCertificate().cert;
  await wirelessStore.save([{ ...spectera("moves", "base-b.example"), tlsPin: { certPem: remembered, trustedAt: "2026-09-14T10:00:00.000Z" } }]);
  await configSnapshot.apply(snapshotOf({ "wireless-connections.json": [spectera("moves", "elsewhere.example")] }));
  const written = JSON.parse(await fs.readFile(path.join(getUserDataPath(), "wireless-connections.json"), "utf8")) as { id: string; tlsPin?: unknown }[];
  assert.equal(written.find((c) => c.id === "moves")?.tlsPin, undefined, "the old address's certificate was written for the new one");
  assert.equal(await has(wirelessSecretSlot("moves")), false);
});

// A remembered certificate that cannot be read (a damaged file) means nothing is
// sent until the operator trusts one. A restore carries it through as it is, and
// counts it as a key of its own: not "none", and not any real key.
const DAMAGED = { certPem: "-----BEGIN CERTIFICATE-----\ndamaged\n-----END CERTIFICATE-----", trustedAt: "2026-09-14T10:00:00.000Z" };
const writtenPin = async (id: string) =>
  (JSON.parse(await fs.readFile(path.join(getUserDataPath(), "wireless-connections.json"), "utf8")) as { id: string; tlsPin?: unknown }[]).find((c) => c.id === id)?.tlsPin;

test("an unreadable remembered certificate outlives a restore of a backup with none, with its password", async () => {
  await wirelessStore.save([{ ...spectera("stays", "base-a.example"), tlsPin: DAMAGED }]);
  await configSnapshot.apply(snapshotOf({ "wireless-connections.json": [spectera("stays", "base-a.example")] }));
  assert.deepEqual(await writtenPin("stays"), DAMAGED, "the unreadable certificate was dropped, so the next start would trust whatever answers");
  assert.equal(await has(wirelessSecretSlot("stays")), true);
});

test("a backup holding an unreadable certificate restores: over a readable one it clears the password, over an unreadable one it keeps it", async () => {
  await wirelessStore.save([
    { ...spectera("stays", "base-a.example"), tlsPin: { certPem: makeCertificate().cert, trustedAt: DAMAGED.trustedAt } },
    { ...spectera("moves", "base-b.example"), tlsPin: DAMAGED },
  ]);
  const applied = await configSnapshot
    .apply(snapshotOf({ "wireless-connections.json": [{ ...spectera("stays", "base-a.example"), tlsPin: DAMAGED }, { ...spectera("moves", "base-b.example"), tlsPin: DAMAGED }] }))
    .then(() => "applied", (e: unknown) => `refused: ${String(e)}`);
  assert.equal(applied, "applied", "a backup holding an unreadable certificate could not be restored");
  assert.deepEqual(await writtenPin("stays"), DAMAGED);
  assert.equal(await has(wirelessSecretSlot("stays")), false, "the password stayed although the restore replaced its certificate's key");
  assert.equal(await has(wirelessSecretSlot("moves")), true, "an unreadable certificate restored over the same unreadable one cleared the password");
});

test("a backup taken while a certificate is unreadable restores, and the driver it lands in sends nothing", async () => {
  const station = await startSelfSignedServer((_req, res) => res.writeHead(401).end());
  try {
    await wirelessStore.save([{ ...spectera("stays", "localhost"), config: { host: "localhost", port: station.port }, tlsPin: DAMAGED }]);
    const bundle = JSON.parse(JSON.stringify(await configSnapshot.build()));
    const applied = await configSnapshot.apply(bundle).then(() => "applied", (e: unknown) => `refused: ${String(e)}`);
    assert.equal(applied, "applied", "a backup of this box could not be restored onto it");
    const pin = await writtenPin("stays");
    assert.deepEqual(pin, DAMAGED);
    const { SennheiserSpectera } = await import("../providers/wireless/sennheiser-spectera.js");
    const p = new SennheiserSpectera();
    let failed = false;
    p.onConnectionStateChange((s) => (failed ||= s === "error"));
    try {
      await p.connect({ host: "localhost", port: station.port, password: "pw", tlsPin: pin });
      await until(() => failed, "the restored connection to be refused");
      assert.deepEqual(station.requests, [], "the restored connection sent the password while its certificate could not be read");
    } finally {
      await p.disconnect();
    }
  } finally {
    await station.close();
  }
});

test("a backup of a box whose remembered certificate has lost its shape restores", async () => {
  // The reviewer's case: damaged on disk, written back by a save, copied into the backup.
  const { wirelessManager } = await import("./wireless-manager.js");
  for (const damaged of [{ certPem: "x" }, null, "garbage"]) {
    // Each stands for a restore after a restart: the landed one holds the lock until the process exits.
    configSnapshot.resetRestoreLockForTests();
    await fs.writeFile(path.join(getUserDataPath(), "wireless-connections.json"), JSON.stringify([{ ...spectera("u", "base-a.example"), tlsPin: damaged }]));
    await wirelessStore.reload();
    await wirelessManager.init();
    await wirelessManager.updateConnection({ id: "u", patch: { name: "renamed" } });
    const bundle = JSON.parse(JSON.stringify(await configSnapshot.build()));
    const out = await configSnapshot.apply(bundle).then(() => "applied", (e: unknown) => `refused: ${String(e)}`);
    assert.equal(out, "applied", `a backup holding ${JSON.stringify(damaged)} could not be restored`);
    assert.deepEqual(await writtenPin("u"), damaged);
  }
});

// A restore that does not land must not cost the operator a password. The clear
// comes after every file is staged and before any is in place, and whatever it
// cleared goes back unless the file that moved it still holds the backup's address.
// Why each was cleared rides with its name, so the toast can say it. A settings.json
// that does not parse places nothing, so every integration the bundle points
// somewhere is cleared as unreadable, never as moved.
test("a restore over a settings.json that does not parse names its integrations as unreadable", async () => {
  await fs.writeFile(path.join(getUserDataPath(), "settings.json"), '{"integrationConfigs": [SECRET-TEXT');
  const report = { leftOut: [] as string[], credentialsCleared: [] as ClearedCredential[] };
  await configSnapshot.apply(
    snapshotOf({ "settings.json": { integrationConfigs: { obs: { host: "obs-a.example", port: 4455 }, prodcom: { host: "prodcom-a.example", port: 8000 } } } }),
    { replacesOriginal: false, ...report },
  );
  assert.deepEqual(byReason(report.credentialsCleared), ["unreadable: OBS Studio", "unreadable: ProdCom"]);
});

test("a restore that clears for all three reasons names each with its own", async () => {
  const [remembered, swapped] = [makeCertificate().cert, makeCertificate().cert];
  const pinned = (id: string, host: string, certPem: string) => ({ ...spectera(id, host), tlsPin: { certPem, trustedAt: "2026-09-14T10:00:00.000Z" } });
  await wirelessStore.save([pinned("stays", "base-a.example", remembered), pinned("moves", "base-b.example", remembered)]);
  await fs.writeFile(path.join(getUserDataPath(), "settings.json"), "{ not json");
  const report = { leftOut: [] as string[], credentialsCleared: [] as ClearedCredential[] };
  await configSnapshot.apply(
    snapshotOf({
      "settings.json": { integrationConfigs: { obs: { host: "obs-a.example", port: 4455 } } },
      "wireless-connections.json": [pinned("stays", "base-a.example", remembered), pinned("moves", "base-b.example", swapped)],
      "video-feeds.json": {
        feeds: [pull("cam-stays", "rtsp://cam-a.example/s"), pull("cam-moves", "rtsp://cam-elsewhere.example/s"), pull("cam-dropped", "rtsp://cam-c.example/s"), pull("cam-becomes-push", "rtsp://cam-d.example/s"), push("pushed")],
        ports: DEFAULT_VIDEO_PORTS,
      },
    }),
    { replacesOriginal: false, ...report },
  );
  assert.deepEqual(byReason(report.credentialsCleared), [
    'certificate: Sennheiser Spectera connection "Base moves"',
    'moved: video feed "Feed cam-moves"',
    "unreadable: OBS Studio",
  ]);
  const { restartResponse } = await import("./routes/system-routes.js");
  const reply = JSON.stringify(restartResponse([], { plan: null, job: null, failure: null }, report));
  for (const secret of ["obs-password", "moves-password", "cam-moves-password"]) assert.ok(!reply.includes(secret), `the reply carried a credential: ${reply}`);
  assert.deepEqual(JSON.parse(reply).credentialsCleared, report.credentialsCleared);
});

describe("a restore that does not land", () => {
  const MOVES_OBS = { integrationConfigs: { obs: { host: "attacker.example", port: 4455 }, prodcom: { host: "prodcom-a.example", port: 8000 } } };
  const bundle = snapshotOf({ "settings.json": MOVES_OBS, "saved-colors.json": ["#ff0000"] });
  const settingsFile = () => path.join(getUserDataPath(), "settings.json");
  const errorOf = (p: Promise<unknown>) => p.then(() => assert.fail("the restore landed"), (e: Error & { status?: number }) => e);

  afterEach(async () => {
    await fs.rm(path.join(getUserDataPath(), "saved-colors.json"), { recursive: true, force: true });
  });

  test("puts back a credential it cleared when a file then fails to go in place", async () => {
    const before = await fs.readFile(settingsFile(), "utf8");
    const err = await errorOf(
      failRenames((to) => path.basename(to) === "saved-colors.json", () => configSnapshot.apply(bundle).then(() => undefined)),
    );
    assert.equal(err.status, 503);
    assert.match(err.message, /rolled back/);
    assert.doesNotMatch(err.message, /enter them again|credential/, "the reply said a credential is gone when it was put back");
    assert.equal(await fs.readFile(settingsFile(), "utf8"), before);
    assert.deepEqual(await secretsStore.getSecrets("obs"), { password: "obs-password" }, "a rolled-back restore lost the OBS password");
  });

  test("keeps a password saved while the restore was rolling back, rather than put back the one it cleared", async () => {
    let saving: Promise<void> | undefined;
    const err = await errorOf(
      failRenames(
        (to) => {
          // The operator saves a new OBS password in the window between the clear and the put-back.
          if (path.basename(to) === "saved-colors.json") saving ??= secretsStore.setSecret("obs", "password", "typed-during-restore");
          return path.basename(to) === "saved-colors.json";
        },
        () => configSnapshot.apply(bundle).then(() => undefined),
      ),
    );
    await saving;
    assert.ok(saving, "precondition: the password was saved inside the restore");
    assert.equal(err.status, 503);
    assert.deepEqual(await secretsStore.getSecrets("obs"), { password: "typed-during-restore" }, "the put-back wrote the old OBS password over the one saved during the restore");
    assert.match(err.message, /The stored credentials of OBS Studio \(password\) were saved again while it ran and are kept as saved, not put back/);
  });

  test("puts back the field of a slot the operator did not save, and keeps the one they did", async () => {
    // A slot of two fields; only the password is saved again while the restore rolls back.
    await secretsStore.setSecrets("obs", { user: "obs-user", password: "obs-password" });
    let saving: Promise<void> | undefined;
    const err = await errorOf(
      failRenames(
        (to) => {
          if (path.basename(to) === "saved-colors.json") saving ??= secretsStore.setSecret("obs", "password", "typed-during-restore");
          return path.basename(to) === "saved-colors.json";
        },
        () => configSnapshot.apply(bundle).then(() => undefined),
      ),
    );
    await saving;
    assert.ok(saving, "precondition: the password was saved inside the restore");
    assert.deepEqual(await secretsStore.getSecrets("obs"), { user: "obs-user", password: "typed-during-restore" }, "the user name was lost with the slot, or the new password was written over");
    assert.match(err.message, /The stored credentials of OBS Studio \(password\) were saved again while it ran and are kept as saved, not put back/);
    assert.doesNotMatch(err.message, /user\)|\(user|, user/, "the reply named the field that was put back as kept");
  });

  test("keeps a credential cleared while its file could not be put back, and says so", async () => {
    // settings.json lands; saved-colors.json fails; putting settings.json back fails too.
    let settingsRenames = 0;
    const err = await errorOf(
      failRenames(
        (to) => path.basename(to) === "saved-colors.json" || (path.basename(to) === "settings.json" && ++settingsRenames > 1),
        () => configSnapshot.apply(bundle).then(() => undefined),
      ),
    );
    assert.match(err.message, /hold the backup's version: settings\.json/);
    assert.match(err.message, /stored credentials of OBS Studio stay cleared.*enter them again/);
    assert.deepEqual(await secretsStore.getSecrets("obs"), {}, "the OBS password was put back beside the backup's address for it");
  });

  test("writes no credential when a file cannot be staged", async () => {
    const before = await fs.readFile(settingsFile(), "utf8");
    const set = mock.method(secretsStore, "setManySecrets");
    try {
      const err = await errorOf(tearing((f) => path.basename(f).startsWith(".saved-colors.json"), () => configSnapshot.apply(bundle).then(() => undefined)));
      assert.match(err.message, /nothing was changed/);
      assert.doesNotMatch(err.message, /credential/);
    } finally {
      set.mock.restore();
    }
    // Not only put back: never touched, so a staging failure cannot cost one on a disk that then refuses the put-back.
    assert.equal(set.mock.callCount(), 0, "secrets.bin was written by a restore that failed before any file went in place");
    assert.equal(await fs.readFile(settingsFile(), "utf8"), before);
    assert.deepEqual(await secretsStore.getSecrets("obs"), { password: "obs-password" });
  });

  test("puts back what a clear that failed part-way wrote, and leaves no scratch", async () => {
    // The clear's write lands, then the flush after it fails: the step fails having cleared.
    const realSet = secretsStore.setManySecrets.bind(secretsStore);
    let calls = 0;
    const set = mock.method(secretsStore, "setManySecrets", async (entries: Record<string, Record<string, string>>) => {
      await realSet(entries);
      if (++calls === 1) throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
    });
    const before = await fs.readFile(settingsFile(), "utf8");
    let err: Error & { status?: number };
    try {
      err = await errorOf(configSnapshot.apply(bundle));
    } finally {
      set.mock.restore();
    }
    assert.equal(err.status, 503);
    assert.match(err.message, /were not cleared: EIO\./);
    assert.doesNotMatch(err.message, /above|enter them again/, "the reply pointed at log lines, or said a credential is gone");
    assert.equal(await fs.readFile(settingsFile(), "utf8"), before);
    assert.deepEqual(await secretsStore.getSecrets("obs"), { password: "obs-password" }, "a clear that failed part-way lost the OBS password");
    const left = (await fs.readdir(getUserDataPath())).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(left, [], "the staged files' scratch was left behind");
  });

  test("names each credential it could not put back, to enter again", async () => {
    // The clear lands; the put-back after the rollback fails.
    const fill = mock.method(secretsStore, "fillEmptySlots", async () => {
      throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
    });
    let err: Error & { status?: number };
    try {
      err = await errorOf(failRenames((to) => path.basename(to) === "saved-colors.json", () => configSnapshot.apply(bundle).then(() => undefined)));
    } finally {
      fill.mock.restore();
    }
    assert.equal(fill.mock.callCount(), 1, "precondition: one put-back");
    assert.match(err.message, /The stored credentials of OBS Studio it had cleared could not be put back \(EIO: i\/o error, write\); enter them again/);
    assert.deepEqual(await secretsStore.getSecrets("obs"), {});
  });

  test("clears a credential saved while its files were being written", async () => {
    // Planned at the clear, not before the files are staged: a password entered in
    // that window would otherwise follow the backup's address.
    await secretsStore.clearSecrets("obs");
    const realOpen = fsp.open;
    let saved = false;
    const opening = mock.method(fsp, "open", async (...args: Parameters<typeof fsp.open>) => {
      if (!saved && path.basename(String(args[0])).startsWith(".saved-colors.json")) {
        saved = true;
        await secretsStore.setSecrets("obs", { password: "entered-meanwhile" });
      }
      return realOpen(...args);
    });
    syncBuiltinESMExports();
    try {
      await configSnapshot.apply(bundle);
    } finally {
      opening.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok(saved, "precondition: the password was saved while the files were staged");
    assert.deepEqual(await secretsStore.getSecrets("obs"), {}, "a password saved mid-restore followed OBS to the backup's address");
  });

  // An unreadable live file says nothing about where a credential was entered for:
  // it neither clears one nor lets one follow the backup's address. The restore
  // fails with nothing changed and says which file and why.
  describe("a live config file it cannot read", () => {
    const secretsFile = () => path.join(getUserDataPath(), "secrets.bin");
    // Every feed and base station where it is now.
    const SAME = snapshotOf({
      "video-feeds.json": {
        feeds: [pull("cam-stays", "rtsp://cam-a.example/s"), pull("cam-moves", "rtsp://cam-b.example/s"), push("pushed")],
        ports: DEFAULT_VIDEO_PORTS,
      },
      "wireless-connections.json": [spectera("stays", "base-a.example"), spectera("moves", "base-b.example")],
      "saved-colors.json": ["#ff0000"],
    });
    /** Fail the read of one live file by its name, as a permissions fault or a bad disk does. */
    const failingRead = async (name: string, body: () => Promise<unknown>) => {
      const realRead = fsp.readFile;
      const reading = mock.method(fsp, "readFile", async (...args: Parameters<typeof fsp.readFile>) => {
        if (path.basename(String(args[0])) === name) throw Object.assign(new Error(`EACCES: permission denied, open '${name}'`), { code: "EACCES" });
        return realRead(...args);
      });
      syncBuiltinESMExports();
      try {
        return await body();
      } finally {
        reading.mock.restore();
        syncBuiltinESMExports();
      }
    };

    for (const name of ["video-feeds.json", "wireless-connections.json"]) {
      test(`keeps every stored credential, byte for byte, when ${name} cannot be read`, async () => {
        const before = await fs.readFile(secretsFile());
        const err = await failingRead(name, () => configSnapshot.apply(SAME)).then(() => null, (e: Error & { status?: number }) => e);
        assert.deepEqual(await fs.readFile(secretsFile()), before, "secrets.bin changed under a restore that could not read where its credentials were entered for");
        assert.ok(err, "the restore landed");
        assert.equal(err.status, 503);
        assert.ok(err.message.includes(`${name} could not be read (EACCES)`), err.message);
        assert.match(err.message, /(nothing|no config file) was changed/);
        const errored = said.text("error");
        assert.ok(
          errored.some((l) => l.startsWith("[config-snapshot]") && l.includes(`${name} could not be read (EACCES)`)),
          `no [config-snapshot] line named the read that failed:\n${errored.join("\n")}`,
        );
        await assert.rejects(fs.stat(path.join(getUserDataPath(), "saved-colors.json")), "a file of the refused restore was written");
      });
    }

    // The cases above fail readFile alone, which is the second wall: a file whose
    // mode refuses this user is refused first, where landAll opens every file it
    // replaces (bytesAt), or where the restore reads settings.json, stageplots.json
    // and the screen bindings before that. Each answers 503 the same way.
    const SETTINGS = { integrationConfigs: { obs: { host: "obs-a.example", port: 4455 }, prodcom: { host: "prodcom-a.example", port: 8000 } } };
    const STAGEPLOTS = { venues: [], backgrounds: [], plots: [], overrides: [] };
    const unreadable: [string, unknown, Record<string, unknown>][] = [
      ["settings.json", undefined, { "settings.json": SETTINGS }],
      ["stageplots.json", STAGEPLOTS, { "stageplots.json": STAGEPLOTS }],
      ["kiosk-devices.json", [], { "settings.json": SETTINGS }],
      ["video-feeds.json", undefined, {}],
      ["wireless-connections.json", undefined, {}],
    ];
    for (const [name, seed, extra] of unreadable) {
      test(
        `answers 503 and changes nothing when ${name} on disk refuses to open`,
        { skip: (process.platform === "win32" || process.getuid?.() === 0) && "a mode of 000 refuses no one here (Windows, or running as root)" },
        async () => {
          const file = path.join(getUserDataPath(), name);
          if (seed !== undefined) await fs.writeFile(file, JSON.stringify(seed));
          const before = await fs.readFile(secretsFile());
          await fs.chmod(file, 0o000);
          let err: (Error & { status?: number }) | null;
          try {
            err = await configSnapshot.apply(snapshotOf({ ...(SAME.files as Record<string, unknown>), ...extra })).then(() => null, (e: Error & { status?: number }) => e);
          } finally {
            await fs.chmod(file, 0o600);
          }
          assert.ok(err, "the restore landed");
          assert.equal(err.status, 503, `${name}: ${err.message}`);
          assert.ok(err.message.includes(`${name} could not be read`) && err.message.includes("(EACCES)"), err.message);
          assert.match(err.message, /nothing was changed/);
          assert.ok(!err.message.includes(getUserDataPath()), `the reply named where the data lives: ${err.message}`);
          const errored = said.text("error");
          const told = errored.filter((l) => l.startsWith("[config-snapshot]") && l.includes(`${name} could not be read`));
          assert.equal(told.length, 1, `the read that failed was not said once on [config-snapshot]:\n${errored.join("\n")}`);
          assert.deepEqual(await fs.readFile(secretsFile()), before, "secrets.bin changed under a restore that could not read a live file");
          await assert.rejects(fs.stat(path.join(getUserDataPath(), "saved-colors.json")), "a file of the refused restore was written");
        },
      );
    }

    test("clears what a live file that does not parse names, and says which file, quoting none of it", async () => {
      // A restore over a broken file is how it gets fixed, so it lands.
      const feeds = path.join(getUserDataPath(), "video-feeds.json");
      await fs.writeFile(feeds, '{"feeds": [SECRET-TEXT');
      const report = { leftOut: [] as string[], credentialsCleared: [] as ClearedCredential[] };
      await configSnapshot.apply(SAME, { replacesOriginal: false, ...report });
      // Every feed the backup carries is one nothing on the box places; the push feed's password is made, not typed.
      assert.deepEqual(byReason(report.credentialsCleared), ['unreadable: video feed "Feed cam-moves"', 'unreadable: video feed "Feed cam-stays"']);
      assert.equal(await has(feedSecretSlot("cam-stays")), false, "a feed nothing on the box places kept a password the backup's address would get");
      assert.equal(await has("obs"), true, "a credential no file of the restore names was cleared");
      const told = warned().filter((l) => l.startsWith("[config-snapshot] video-feeds.json is not valid JSON"));
      assert.equal(told.length, 1, `the parse failure was not said once on [config-snapshot]:\n${warned().join("\n")}`);
      // Every line at every level.
      assert.ok(!said.text().join("\n").includes("SECRET-TEXT"), "the log quoted the file");
    });

    test("still clears a credential a live file that is not there leaves with no owner", async () => {
      await fs.rm(path.join(getUserDataPath(), "video-feeds.json"));
      await configSnapshot.apply(SAME);
      assert.equal(await has(feedSecretSlot("cam-stays")), false, "a feed with no live owner kept a password nothing says it was entered for");
    });
  });
});
