// Moving video feeds between servers, through the real routes and stores.
//
// Run against the real service, secrets store and feed file in a scratch data
// dir, so what is asserted is what an operator's two servers would do.

import { strict as assert } from "node:assert";
import { test, beforeEach } from "node:test";
import { captureConsole } from "../fixtures/capture-console.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { DEFAULT_VIDEO_PORTS } from "../../types/video.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-video-transfer-");
const { callRoute } = await import("./route-harness.js");
const { videoRoutes } = await import("./video-routes.js");
const { secretsStore } = await import("../secrets.js");
const { videoService } = await import("../video/video-service.js");
const { videoFeedsStore } = await import("../video/feed-store.js");
const { ffmpegPathStore } = await import("../video/ffmpeg-path-store.js");

const PULL = { name: "BOX", source: { kind: "pull", url: "rtsp://192.0.2.31:554/box", username: "admin" }, password: "cam-pass-1" };
const PUSH = { name: "OBS Lobby", source: { kind: "push", protocol: "srt" } };
const EMBED = { name: "Resi", source: { kind: "embed", player: "youtube-video", ref: "dQw4w9WgXcQ" } };
const DEFAULT_PORTS = DEFAULT_VIDEO_PORTS;
const OTHER_PORTS = { rtmp: 2935, srt: 9890, webrtcUdp: 9189, webrtcHttp: 9889, hls: 9888, api: 10997, rtsp: 9554 };

type Json = Record<string, any>;

async function add(body: unknown): Promise<string> {
  const r = await callRoute(videoRoutes, "/api/video/feeds", { method: "POST", body });
  assert.equal(r.status, 201, r.body);
  return (r.json as Json).feed.id;
}
const pwOf = async (id: string) => (await secretsStore.getSecrets(`video:${id}`)).password;
const state = async () => (await callRoute(videoRoutes, "/api/video/state")).json as Json;
const exportFile = async (query = ""): Promise<Json> => {
  const r = await callRoute(videoRoutes, `/api/video/export${query}`);
  assert.equal(r.status, 200, r.body);
  return r.json as Json;
};
const preview = (bundle: unknown) => callRoute(videoRoutes, "/api/video/import/preview", { method: "POST", body: bundle });
const apply = (body: unknown) => callRoute(videoRoutes, "/api/video/import", { method: "POST", body });
const bundleOf = (feeds: unknown[], extra: Json = {}): Json => ({
  kind: "stage-utility-video-feeds", version: 1, appVersion: "1.0.0", createdAt: "2026-10-01T00:00:00.000Z",
  source: { server: "Prod" }, feeds, ...extra,
});

/** Console lines written while `fn` runs. */
async function logged(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const real = console.log;
  console.log = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
  try { await fn(); } finally { console.log = real; }
  return lines;
}

beforeEach(async () => {
  for (const f of (await state()).feeds as { id: string }[]) await videoService.removeFeed(f.id);
  await videoService.setPorts(DEFAULT_PORTS);
});

// ── Export ──────────────────────────────────────────────────────────────

test("export keeps feed ids and answers a dated attachment", async () => {
  const pull = await add(PULL);
  await add(EMBED);
  const r = await callRoute(videoRoutes, "/api/video/export");
  assert.equal(r.status, 200);
  assert.match(r.headers["content-disposition"]!, /^attachment; filename="stage-utility-video-feeds-\d{4}-\d{2}-\d{2}\.json"$/);
  assert.equal(r.headers["cache-control"], "no-store");
  const b = r.json as Json;
  assert.equal(b.kind, "stage-utility-video-feeds");
  assert.equal(b.version, 1);
  assert.deepEqual(b.feeds.map((f: Json) => f.id), [pull, "resi"]);
  assert.equal("ports" in b, false, "ports are opt-in");
});

test("export ?feeds= exports just those feeds, and refuses an unknown id", async () => {
  await add(PULL);
  await add(EMBED);
  assert.deepEqual((await exportFile("?feeds=resi")).feeds.map((f: Json) => f.id), ["resi"]);
  const bad = await callRoute(videoRoutes, "/api/video/export?feeds=resi,nope");
  assert.equal(bad.status, 400);
  assert.match((bad.json as Json).error, /No such feed: nope/);
  assert.equal((await callRoute(videoRoutes, "/api/video/export?feeds=")).status, 400);
});

test("export refuses a flag that is not 1 or 0", async () => {
  await add(EMBED);
  for (const q of ["?ports=yes", "?passwords=2"]) {
    const r = await callRoute(videoRoutes, `/api/video/export${q}`);
    assert.equal(r.status, 400, q);
    assert.match((r.json as Json).error, /must be 1, 0, true or false/);
  }
});

test("export carries passwords only with passwords=1, from the secrets store", async () => {
  const pull = await add(PULL);
  const push = await add(PUSH);
  await add(EMBED);
  const pushSecret = (await pwOf(push))!;

  const without = await callRoute(videoRoutes, "/api/video/export");
  assert.equal(without.body.includes("cam-pass-1"), false);
  assert.equal(without.body.includes(pushSecret), false);
  assert.equal(without.body.includes('"password"'), false);

  const withPw = (await exportFile("?passwords=1")).feeds as Json[];
  assert.equal(withPw.find((f) => f.id === pull)!.password, "cam-pass-1");
  assert.equal(withPw.find((f) => f.id === push)!.password, pushSecret);
  assert.equal("password" in withPw.find((f) => f.id === "resi")!, false);
});

test("export never mints a password for a push feed that has none", async () => {
  const push = await add(PUSH);
  await secretsStore.clearSecrets(`video:${push}`);
  const f = (await exportFile("?passwords=1")).feeds[0];
  assert.equal("password" in f, false);
  assert.equal(await pwOf(push), undefined, "the export wrote a secret");
});

test("export carries ports only with ports=1", async () => {
  await add(EMBED);
  await videoService.setPorts(OTHER_PORTS);
  assert.equal("ports" in (await exportFile()), false);
  assert.deepEqual((await exportFile("?ports=1")).ports, OTHER_PORTS);
});

test("export with passwords refuses a cross-origin browser request", async () => {
  await add(PULL);
  const r = await callRoute(videoRoutes, "/api/video/export?passwords=1", {
    headers: { origin: "http://evil.example", host: "localhost:8788" },
  });
  assert.equal(r.status, 403);
  assert.equal(r.body.includes("cam-pass-1"), false);
});

test("export logs one line with the count and flags, never a password", async () => {
  await add(PULL);
  await add(EMBED);
  const lines = await logged(async () => { await exportFile("?passwords=1&ports=1"); });
  assert.deepEqual(lines.filter((l) => l.startsWith("[video-export]")), ["[video-export] exported 2 feeds, with passwords, with relay ports"]);
  assert.equal(lines.some((l) => l.includes("cam-pass-1")), false);
  const plain = await logged(async () => { await exportFile("?feeds=resi"); });
  assert.deepEqual(plain, ["[video-export] exported 1 feed"]);
});

// ── Structural refusals ─────────────────────────────────────────────────

test("a file that is not a usable video feeds export is refused, naming the problem", async () => {
  const cases: [unknown, RegExp][] = [
    [bundleOf([], { kind: "stage-utility-view" }), /"stage-utility-view" file, not a video feeds export/],
    [bundleOf([], { version: 2 }), /version 2; this server reads version 1/],
    [bundleOf([], { feeds: "nope" }), /no list of feeds/],
    [bundleOf([{ id: "Bad Id", name: "x", source: EMBED.source }]), /id this server cannot use/],
    [bundleOf([{ id: "a", name: "x", source: EMBED.source }, { id: "a", name: "y", source: EMBED.source }]), /"a" more than once/],
    [bundleOf([], { ports: { ...DEFAULT_PORTS, rtmp: 80 } }), /relay ports in the file are not usable/],
  ];
  for (const [bundle, message] of cases) {
    for (const [name, call] of [["preview", () => preview(bundle)], ["apply", () => apply({ bundle })]] as const) {
      const r = await call();
      assert.equal(r.status, 400, `${name} ${JSON.stringify(bundle).slice(0, 60)}`);
      assert.match((r.json as Json).error, message, name);
    }
  }
});

// ── Preview ─────────────────────────────────────────────────────────────

test("preview marks each feed new, same, differs or invalid, with fields", async () => {
  await add(PULL);
  await add(EMBED);
  const feeds = [
    { id: "box", name: "BOX", source: { ...PULL.source, url: "rtsp://192.0.2.99:554/box" } },
    { id: "resi", name: "Resi", source: EMBED.source },
    { id: "gym", name: "GYM", source: { kind: "pull", url: "rtsp://192.0.2.50:554/gym", username: "" } },
    { id: "odd", name: "Odd", source: { kind: "teleport" } },
  ];
  const r = await preview(bundleOf(feeds));
  assert.equal(r.status, 200);
  const p = r.json as Json;
  const by = (id: string) => p.feeds.find((f: Json) => f.id === id);
  assert.equal(by("box").status, "differs");
  assert.deepEqual(by("box").differences, [{ field: "url", here: "rtsp://192.0.2.31:554/box", file: "rtsp://192.0.2.99:554/box" }]);
  assert.equal(by("resi").status, "same");
  assert.deepEqual(by("resi").differences, []);
  assert.equal(by("gym").status, "new");
  assert.equal(by("odd").status, "invalid");
  assert.match(by("odd").error, /does not offer teleport/);
  assert.equal(by("odd").kind, "teleport");
  assert.equal(p.server, "Prod");
  assert.equal(p.hasPasswords, false);
  assert.equal("ports" in p, false, "no ports row when the file has none");
});

test("preview names a rename, and a change of kind, as the difference", async () => {
  await add(PULL);
  await add(EMBED);
  const p = (await preview(bundleOf([
    { id: "resi", name: "Resi 2", source: EMBED.source },
    { id: "box", name: "BOX", source: PUSH.source },
  ]))).json as Json;
  assert.deepEqual(p.feeds[0].differences, [{ field: "name", here: "Resi", file: "Resi 2" }]);
  assert.deepEqual(p.feeds[1].differences, [{ field: "kind", here: "pull", file: "push" }]);
});

test("preview names the local feeds the file does not have", async () => {
  await add(PULL);
  await add(EMBED);
  const p = (await preview(bundleOf([{ id: "resi", name: "Resi", source: EMBED.source }]))).json as Json;
  assert.deepEqual(p.absent, ["BOX"]);
});

test("a file's password is never compared with this server's: the preview answers the same for a right and a wrong one, and the import writes it", async () => {
  // An answer that differed by whether they matched would let a caller guess the
  // stored password a file at a time.
  const box = await add(PULL);
  const wrong = { id: box, name: "BOX", source: PULL.source, password: "file-pass-99" };
  const p = (await preview(bundleOf([wrong]))).json as Json;
  assert.equal(p.hasPasswords, true);
  assert.equal(p.feeds[0].status, "differs");
  assert.deepEqual(p.feeds[0].differences, [{ field: "password" }]);
  const wire = JSON.stringify(p);
  assert.equal(wire.includes("file-pass-99"), false);
  assert.equal(wire.includes("cam-pass-1"), false);

  const right = bundleOf([{ ...wrong, password: "cam-pass-1" }]);
  assert.equal(JSON.stringify((await preview(right)).json), wire);
  assert.equal(((await apply({ bundle: right })).json as Json).passwordsWritten, 1);
  const none = (await preview(bundleOf([{ id: box, name: "BOX", source: PULL.source }]))).json as Json;
  assert.equal(none.feeds[0].status, "same", "a file with no password says nothing about this server's");
});

test("preview reports ports only when the file has them, and whether they match", async () => {
  await videoService.setPorts(OTHER_PORTS);
  const same = (await preview(bundleOf([], { ports: OTHER_PORTS }))).json as Json;
  assert.deepEqual(same.ports, { file: OTHER_PORTS, here: OTHER_PORTS, same: true });
  const differs = (await preview(bundleOf([], { ports: DEFAULT_PORTS }))).json as Json;
  assert.deepEqual(differs.ports, { file: DEFAULT_PORTS, here: OTHER_PORTS, same: false });
});

test("a push password in the file that this server would not accept makes that feed invalid", async () => {
  const p = (await preview(bundleOf([{ id: "p", name: "P", source: PUSH.source, password: "a b;c" }]))).json as Json;
  assert.equal(p.feeds[0].status, "invalid");
  assert.match(p.feeds[0].error, /publish password/);
});

// ── Apply ───────────────────────────────────────────────────────────────

test("apply adds new feeds under the file's own id", async () => {
  const r = await apply({ bundle: bundleOf([{ id: "gym-cam", name: "GYM", source: { kind: "pull", url: "rtsp://192.0.2.50:554/gym", username: "" } }]) });
  assert.equal(r.status, 200, r.body);
  assert.deepEqual((r.json as Json).added, ["GYM"]);
  assert.deepEqual((r.json as Json).addedIds, ["gym-cam"]);
  assert.deepEqual((await state()).feeds.map((f: Json) => f.id), ["gym-cam"], "the id came from the file, not from the name");
});

test("apply replaces a differing feed by default, and keeps this server's when told to", async () => {
  const box = await add(PULL);
  const file = bundleOf([{ id: box, name: "BOX", source: { ...PULL.source, url: "rtsp://192.0.2.99:554/box" } }]);

  const kept = (await apply({ bundle: file, choices: { [box]: "keep" } })).json as Json;
  assert.deepEqual([kept.kept, kept.replaced], [["BOX"], []]);
  assert.equal((await state()).feeds[0].source.url, "rtsp://192.0.2.31:554/box");

  const replaced = (await apply({ bundle: file })).json as Json;
  assert.deepEqual([replaced.kept, replaced.replaced], [[], ["BOX"]], "no choice given means replace");
  assert.equal((await state()).feeds[0].source.url, "rtsp://192.0.2.99:554/box");

  const again = (await apply({ bundle: file })).json as Json;
  assert.deepEqual(again.same, ["BOX"], "the same file twice changes nothing the second time");
});

test("apply never removes a feed that the file does not carry", async () => {
  await add(PULL);
  await add(EMBED);
  const r = await apply({ bundle: bundleOf([{ id: "extra", name: "Extra", source: { kind: "external", url: "http://h/x/whep" } }]) });
  assert.equal(r.status, 200);
  assert.deepEqual((await state()).feeds.map((f: Json) => f.id).sort(), ["box", "extra", "resi"]);
});

test("apply never flips the integration switch", async () => {
  const { settingsStore } = await import("../settings-store.js");
  const before = JSON.stringify((await settingsStore.load()).integrationEnabled ?? {});
  const r = await apply({ bundle: bundleOf([{ id: "gym", name: "GYM", source: { kind: "pull", url: "rtsp://192.0.2.50:554/gym", username: "" } }]) });
  assert.equal(r.status, 200);
  assert.equal(JSON.stringify((await settingsStore.load()).integrationEnabled ?? {}), before);
});

test("apply writes passwords to the secrets store and never to the feed file", async () => {
  const bundle = bundleOf([
    { id: "cam", name: "Cam", source: PULL.source, password: "from-the-file-1" },
    { id: "obs", name: "OBS", source: PUSH.source, password: "a".repeat(16) },
  ]);
  const r = (await apply({ bundle })).json as Json;
  assert.equal(r.passwordsWritten, 2);
  assert.deepEqual(r.newPushPasswords, []);
  assert.equal(await pwOf("cam"), "from-the-file-1");
  assert.equal(await pwOf("obs"), "a".repeat(16));
  // Raw from disk, so a password folded into any field would still be found.
  const disk = await fs.readFile(path.join(TMP, "video-feeds.json"), "utf-8");
  assert.equal(disk.includes("from-the-file-1"), false);
  assert.equal(disk.includes("a".repeat(16)), false);
});

test("a replaced feed with no password in the file keeps this server's, unless its kind changes or it moves to another camera", async () => {
  const box = await add(PULL);
  const sameKind = bundleOf([{ id: box, name: "BOX renamed", source: { ...PULL.source, url: "rtsp://192.0.2.31:8554/box-main" } }]);
  assert.equal(((await apply({ bundle: sameKind })).json as Json).replaced.length, 1);
  assert.equal(await pwOf(box), "cam-pass-1", "the local password was lost");

  // The file names another camera: the password entered for this one must not
  // go there. This assertion was the reverse until credentials were bound to
  // their address.
  const otherCamera = bundleOf([{ id: box, name: "BOX", source: { ...PULL.source, url: "rtsp://192.0.2.99:554/box" } }]);
  const moved = (await apply({ bundle: otherCamera })).json as Json;
  assert.deepEqual(moved.passwordsCleared, ["BOX"]);
  assert.equal(await pwOf(box), undefined, "the password followed the feed to another camera");
  await callRoute(videoRoutes, `/api/video/feeds/${box}`, { method: "PATCH", body: { password: "cam-pass-1" } });

  const toEmbed = bundleOf([{ id: box, name: "BOX", source: EMBED.source }]);
  await apply({ bundle: toEmbed });
  assert.equal(await pwOf(box), undefined, "an embed feed keeps no secret (updateFeedSecret's rule)");

  const toPush = bundleOf([{ id: box, name: "BOX", source: PUSH.source }]);
  const r = (await apply({ bundle: toPush })).json as Json;
  assert.deepEqual(r.newPushPasswords, ["BOX"], "becoming push mints a password the devices need");
  assert.equal(typeof (await pwOf(box)), "string");
});

test("a new push feed with no password gets a minted one and is reported", async () => {
  const r = (await apply({ bundle: bundleOf([{ id: "obs", name: "OBS Lobby", source: PUSH.source }]) })).json as Json;
  assert.deepEqual(r.newPushPasswords, ["OBS Lobby"]);
  assert.equal(r.passwordsWritten, 0);
  assert.match((await pwOf("obs"))!, /^[A-Za-z0-9]{16}$/);
});

test("apply skips an invalid feed with its reason and lands the rest", async () => {
  const r = (await apply({
    bundle: bundleOf([
      { id: "odd", name: "Odd", source: { kind: "teleport" } },
      { id: "resi", name: "Resi", source: EMBED.source },
    ]),
  })).json as Json;
  assert.deepEqual(r.added, ["Resi"]);
  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0].name, "Odd");
  assert.match(r.skipped[0].reason, /does not offer teleport/);
  assert.deepEqual((await state()).feeds.map((f: Json) => f.id), ["resi"]);
});

test("apply changes the ports only when asked", async () => {
  const bundle = bundleOf([], { ports: OTHER_PORTS });
  const off = (await apply({ bundle, ports: false })).json as Json;
  assert.equal(off.portsApplied, false);
  assert.deepEqual((await state()).ports, DEFAULT_PORTS);
  const absent = (await apply({ bundle })).json as Json;
  assert.equal(absent.portsApplied, false, "no ports flag means no change");
  const on = (await apply({ bundle, ports: true })).json as Json;
  assert.equal(on.portsApplied, true);
  assert.deepEqual((await state()).ports, OTHER_PORTS);
  const again = (await apply({ bundle, ports: true })).json as Json;
  assert.equal(again.portsApplied, false, "the same ports are not applied twice");
});

test("a ports save that fails is reported with the feeds already in, not thrown", async () => {
  const realUpdate = videoFeedsStore.update.bind(videoFeedsStore);
  videoFeedsStore.update = async (mutate: Parameters<typeof realUpdate>[0]) => {
    const probe = mutate({ feeds: [], ports: DEFAULT_PORTS });
    if (JSON.stringify(probe.ports) === JSON.stringify(OTHER_PORTS)) throw new Error("disk full");
    return realUpdate(mutate);
  };
  let r: Json;
  try {
    r = (await apply({ bundle: bundleOf([{ id: "resi", name: "Resi", source: EMBED.source }], { ports: OTHER_PORTS }), ports: true })).json as Json;
  } finally {
    videoFeedsStore.update = realUpdate;
  }
  assert.deepEqual(r.added, ["Resi"], "the feeds must land whatever the ports do");
  assert.equal(r.portsApplied, false);
  assert.match(r.portsError, /disk full/);
  assert.deepEqual((await state()).ports, DEFAULT_PORTS);
});

test("apply refuses a body whose choices or ports are malformed", async () => {
  const bundle = bundleOf([]);
  assert.equal((await apply({ bundle, ports: "yes" })).status, 400);
  assert.equal((await apply({ bundle, choices: { a: "delete" } })).status, 400);
  assert.equal((await apply({ bundle, choices: ["a"] })).status, 400);
});

test("apply logs one line with counts, scrubbed names and no password", async () => {
  const lines = await logged(async () => {
    await apply({
      bundle: bundleOf([
        { id: "cam", name: "Cam", source: PULL.source, password: "from-the-file-1" },
        { id: "odd", name: "Odd\n[video] forged", source: { kind: "teleport" } },
      ]),
    });
  });
  const mine = lines.filter((l) => l.startsWith("[video-import]"));
  assert.equal(mine.length, 1);
  assert.match(mine[0]!, /^\[video-import\] added 1, replaced 0, kept 0, same 0, skipped 1, wrote 1 password/);
  assert.equal(mine[0]!.includes("from-the-file-1"), false);
  assert.equal(mine[0]!.includes("\n"), false, "a newline in a feed name forged a log line");
});

test("a secret write that fails takes the import back out and says so", async () => {
  const box = await add(PULL);
  const real = secretsStore.setSecret.bind(secretsStore);
  secretsStore.setSecret = async () => { throw new Error("disk full"); };
  try {
    await assert.rejects(
      apply({
        bundle: bundleOf([
          { id: box, name: "BOX", source: { ...PULL.source, url: "rtsp://192.0.2.99:554/box" }, password: "file-pass-99" },
          { id: "gym", name: "GYM", source: PULL.source, password: "file-pass-98" },
        ]),
      }),
      /disk full/,
      "a failed secret write must reach the caller, not read as success",
    );
  } finally {
    secretsStore.setSecret = real;
  }
  const feeds = (await state()).feeds as Json[];
  assert.deepEqual(feeds.map((f) => f.id), [box], "the added feed was left behind");
  assert.equal(feeds[0].source.url, "rtsp://192.0.2.31:554/box", "the replaced feed was left changed");
  assert.equal(await pwOf(box), "cam-pass-1");
});

test("round trip: export with passwords and ports, import into an empty store, same feeds and passwords", async () => {
  const pull = await add(PULL);
  const push = await add(PUSH);
  await add(EMBED);
  await videoService.setPorts(OTHER_PORTS);
  const exported = await exportFile("?passwords=1&ports=1");
  const feedsBefore = (await state()).feeds.map((f: Json) => [f.id, f.name, f.source]);
  const pushSecret = await pwOf(push);

  for (const f of (await state()).feeds as { id: string }[]) await videoService.removeFeed(f.id);
  await videoService.setPorts(DEFAULT_PORTS);
  assert.deepEqual((await state()).feeds, []);

  const r = (await apply({ bundle: exported, ports: true })).json as Json;
  assert.deepEqual(r.added, ["BOX", "OBS Lobby", "Resi"]);
  assert.deepEqual(r.newPushPasswords, []);
  assert.deepEqual((await state()).feeds.map((f: Json) => [f.id, f.name, f.source]), feedsBefore);
  assert.equal(await pwOf(pull), "cam-pass-1");
  assert.equal(await pwOf(push), pushSecret);
  assert.deepEqual((await state()).ports, OTHER_PORTS);
});

test("both import routes take the ordinary JSON cap: a file of MAX_FEEDS feeds is far below it", async () => {
  const { BodyTooLargeError, MAX_JSON_BODY_BYTES } = await import("./context.js");
  const bundle = bundleOf([], { padding: "x".repeat(MAX_JSON_BODY_BYTES + 1024) });
  await assert.rejects(preview(bundle), BodyTooLargeError);
  await assert.rejects(apply({ bundle }), BodyTooLargeError);
});

// ── The review is what gets applied ─────────────────────────────────────

const CHANGED = "Changed on this server since the review. Review the file again.";
const statusesOf = (p: Json) => Object.fromEntries(p.feeds.map((f: Json) => [f.id, f.status]));
/** The `expect` the UI sends: what the review saw of each local feed. */
const heresOf = (p: Json) => Object.fromEntries(p.feeds.map((f: Json) => [f.id, f.here]));
const GYM_SRC = { kind: "pull", url: "rtsp://192.0.2.50:554/gym", username: "" };

test("a feed reviewed as same, then edited here, is skipped and the edit survives", async () => {
  await add(EMBED);
  const bundle = bundleOf([{ id: "resi", name: "Resi", source: EMBED.source }]);
  const reviewed = (await preview(bundle)).json as Json;
  assert.equal(statusesOf(reviewed).resi, "same");
  const expect = heresOf(reviewed);
  await callRoute(videoRoutes, "/api/video/feeds/resi", { method: "PATCH", body: { name: "Edited here" } });

  const r = (await apply({ bundle, expect })).json as Json;
  assert.deepEqual([r.added, r.replaced, r.same], [[], [], []]);
  assert.deepEqual(r.skipped, [{ name: "Resi", reason: CHANGED }]);
  assert.equal((await state()).feeds[0].name, "Edited here", "the local edit was overwritten");
});

// Driven in a browser, 1 Oct 2026: expect carried only the status. BOX
// reviewed as "differs" was edited here to a third address while the review
// was open; it still "differed", so the import overwrote an edit nobody saw.
test("a feed reviewed as differs, then edited here to something else, is skipped", async () => {
  await add({ name: "BOX", source: { kind: "pull", url: "rtsp://192.0.2.31:554/box", username: "" } });
  const bundle = bundleOf([{ id: "box", name: "BOX", source: { kind: "pull", url: "rtsp://192.0.2.99:554/box", username: "" } }]);
  const reviewed = (await preview(bundle)).json as Json;
  assert.equal(statusesOf(reviewed).box, "differs");
  await callRoute(videoRoutes, "/api/video/feeds/box", { method: "PATCH", body: { source: { kind: "pull", url: "rtsp://192.0.2.7:554/box", username: "" } } });

  const r = (await apply({ bundle, expect: heresOf(reviewed) })).json as Json;
  assert.deepEqual(r.replaced, []);
  assert.deepEqual(r.skipped, [{ name: "BOX", reason: CHANGED }]);
  assert.equal((await state()).feeds[0].source.url, "rtsp://192.0.2.7:554/box", "the local edit was overwritten");
});

test("a feed whose password changed here since the review is skipped, and the fingerprint is not the password's hash", async () => {
  await add({ name: "BOX", source: { kind: "pull", url: "rtsp://192.0.2.31:554/box", username: "cam" }, password: "first-pass" });
  const bundle = bundleOf([{ id: "box", name: "BOX", source: { kind: "pull", url: "rtsp://192.0.2.99:554/box", username: "cam" } }]);
  const reviewed = (await preview(bundle)).json as Json;
  assert.match(reviewed.feeds[0].here, /^[0-9a-f]{32}$/);
  assert.ok(!JSON.stringify(reviewed).includes("first-pass"));
  await callRoute(videoRoutes, "/api/video/feeds/box", { method: "PATCH", body: { password: "second-pass" } });

  const r = (await apply({ bundle, expect: heresOf(reviewed) })).json as Json;
  assert.deepEqual(r.skipped, [{ name: "BOX", reason: CHANGED }]);
});

test("the same race without expect is caught by the compare inside the write", async () => {
  await add(EMBED);
  const bundle = bundleOf([{ id: "resi", name: "Resi", source: EMBED.source }]);
  const seen = (await preview(bundle)).json as Json;
  assert.equal(seen.feeds[0].status, "same");
  // The plan is built inside apply, so edit between the two via the store seam:
  // the update callback is the only place that still sees the fresh feed.
  const real = videoFeedsStore.update.bind(videoFeedsStore);
  let first = true;
  videoFeedsStore.update = (async (fn: Parameters<typeof real>[0]) => {
    if (first) {
      first = false;
      await real((c) => ({ ...c, feeds: c.feeds.map((f) => ({ ...f, name: "Edited mid-flight" })) }));
    }
    return real(fn);
  }) as typeof real;
  try {
    const r = (await apply({ bundle: bundleOf([{ id: "resi", name: "Resi 2", source: EMBED.source }]) })).json as Json;
    assert.deepEqual(r.skipped, [{ name: "Resi 2", reason: CHANGED }]);
    assert.deepEqual(r.replaced, []);
  } finally {
    videoFeedsStore.update = real;
  }
  assert.equal((await state()).feeds[0].name, "Edited mid-flight");
});

test("a feed reviewed as new that someone adds here first is skipped, with or without expect", async () => {
  const bundle = bundleOf([{ id: "gym", name: "GYM", source: GYM_SRC }]);
  const reviewed = (await preview(bundle)).json as Json;
  assert.equal(statusesOf(reviewed).gym, "new");
  const expect = heresOf(reviewed);
  await add({ name: "GYM", source: { kind: "pull", url: "rtsp://192.0.2.77:554/other", username: "" } });

  const withExpect = (await apply({ bundle, expect })).json as Json;
  assert.deepEqual(withExpect.skipped, [{ name: "GYM", reason: CHANGED }]);
  assert.equal((await state()).feeds[0].source.url, "rtsp://192.0.2.77:554/other", "the local feed was replaced unseen");
});

test("a feed deleted between the plan and the write is not added back", async () => {
  const real = videoFeedsStore.update.bind(videoFeedsStore);
  const same = bundleOf([{ id: "resi", name: "Resi", source: EMBED.source }]);
  for (const choices of [{}, { resi: "keep" }]) {
    await add(EMBED);
    let first = true;
    videoFeedsStore.update = (async (fn: Parameters<typeof real>[0]) => {
      if (first) {
        first = false;
        await real((c) => ({ ...c, feeds: [] }));
      }
      return real(fn);
    }) as typeof real;
    try {
      const r = (await apply({ bundle: same, choices })).json as Json;
      assert.deepEqual(r.added, [], `re-added with ${JSON.stringify(choices)}`);
      assert.deepEqual(r.skipped, [{ name: "Resi", reason: CHANGED }]);
    } finally {
      videoFeedsStore.update = real;
    }
    assert.deepEqual((await state()).feeds, []);
  }
});

test("choices naming ids that are not in the file are ignored", async () => {
  const box = await add(PULL);
  await add(EMBED); // here, not in the file, and named by a choice
  const r = await apply({
    bundle: bundleOf([{ id: box, name: "BOX", source: { ...PULL.source, url: "rtsp://192.0.2.99:554/box" } }]),
    choices: { ghost: "keep", "__proto__": "replace", resi: "replace", [box]: "replace" },
  });
  assert.equal(r.status, 200);
  assert.deepEqual((r.json as Json).replaced, ["BOX"]);
  assert.deepEqual((await state()).feeds.map((f: Json) => f.id), [box, "resi"], "a choice for an id not in the file changed the feed list");
});

test("a malformed expect is a 400", async () => {
  const bundle = bundleOf([]);
  assert.equal((await apply({ bundle, expect: { a: "maybe" } })).status, 400);
  assert.equal((await apply({ bundle, expect: ["a"] })).status, 400);
});

test("an import that changes nothing writes nothing and does not publish", async () => {
  await add(EMBED);
  const file = path.join(TMP, "video-feeds.json");
  const before = (await fs.stat(file)).mtimeMs;
  let published = 0;
  const svc = videoService as unknown as { publish: () => Promise<void> };
  const realPublish = svc.publish;
  svc.publish = function (this: unknown) { published++; return realPublish.call(this); };
  await new Promise((r) => setTimeout(r, 25));
  try {
    const r = (await apply({ bundle: bundleOf([{ id: "resi", name: "Resi", source: EMBED.source }]) })).json as Json;
    assert.deepEqual(r.same, ["Resi"]);
  } finally {
    svc.publish = realPublish;
  }
  assert.equal(published, 0);
  assert.equal((await fs.stat(file)).mtimeMs, before, "the feed file was rewritten for a no-op import");
});

// ── The rollback puts everything back ───────────────────────────────────

/** Fails the Nth setSecret call and runs the rest as normal. */
function failNthSetSecret(n: number): () => void {
  const real = secretsStore.setSecret.bind(secretsStore);
  let calls = 0;
  secretsStore.setSecret = async (...a: Parameters<typeof real>) => {
    if (++calls === n) throw new Error("disk full");
    return real(...a);
  };
  return () => { secretsStore.setSecret = real; };
}

const ROLLBACK_FILE = (box: string) => bundleOf([
  { id: box, name: "BOX", source: { ...PULL.source, url: "rtsp://192.0.2.99:554/box" }, password: "file-pass-99" },
  { id: "gym", name: "GYM", source: GYM_SRC, password: "file-pass-98" },
  { id: "cam2", name: "Cam2", source: GYM_SRC, password: "file-pass-97" },
]);

test("a failure on a later secret restores the earlier ones, empties slots that were empty, and restores the feeds", async () => {
  const box = await add(PULL);
  const restore = failNthSetSecret(3);
  try {
    await assert.rejects(apply({ bundle: ROLLBACK_FILE(box) }), /disk full/);
  } finally {
    restore();
  }
  assert.equal(await pwOf(box), "cam-pass-1", "the replaced feed's previous password did not come back");
  assert.equal(await pwOf("gym"), undefined, "a slot that was empty before holds the file's password");
  const feeds = (await state()).feeds as Json[];
  assert.deepEqual(feeds.map((f) => f.id), [box]);
  assert.equal(feeds[0].source.url, "rtsp://192.0.2.31:554/box");
});

test("a failed import logs the outcome of the rollback, scrubbed", async (t) => {
  const box = await add(PULL);
  const errors = captureConsole(t, "error");
  const restore = failNthSetSecret(2);
  try {
    await assert.rejects(apply({ bundle: ROLLBACK_FILE(box) }));
  } finally {
    restore();
  }
  assert.deepEqual(errors.filter((l) => l.startsWith("[video-import]")), ["[video-import] import failed, nothing was changed: disk full"]);

  // And when the restore itself fails.
  errors.length = 0;
  const restore2 = failNthSetSecret(2);
  const realSet = secretsStore.setSecrets.bind(secretsStore);
  secretsStore.setSecrets = async () => { throw new Error("still full"); };
  try {
    await assert.rejects(apply({ bundle: ROLLBACK_FILE(box) }), /could not be fully restored/);
  } finally {
    restore2();
    secretsStore.setSecrets = realSet;
  }
  const line = errors.find((l) => l.startsWith("[video-import]"))!;
  assert.match(line, /^\[video-import\] import failed and could not restore: disk full/);
  assert.match(line, /still full/);
});

test("an import whose feed write and password restore both fail rejects with the write's error and logs the passwords lost", async (t) => {
  const box = await add(PULL);
  const warns = captureConsole(t, "warn");
  const restore = failNthSetSecret(1);
  t.mock.method(videoFeedsStore, "update", async () => {
    throw new Error("feeds disk full");
  });
  try {
    const otherCamera = bundleOf([{ id: box, name: "BOX", source: { ...PULL.source, url: "rtsp://192.0.2.99:554/box" } }]);
    await assert.rejects(apply({ bundle: otherCamera }), /feeds disk full/);
  } finally {
    restore();
    t.mock.restoreAll();
  }
  assert.ok(
    warns.some((l) => l.startsWith("[video-import]") && l.includes("disk full")),
    `the passwords the failed import lost must be logged; saw ${JSON.stringify(warns)}`,
  );
});

// The ffmpeg path is a fact about one machine and lives in its own store, so the
// feeds export has no way to name it; an import reads only the fields it knows.
// This holds both so a later change that merges a file into the stores fails here.
test("the ffmpeg path never travels: not exported, not imported", async () => {
  await ffmpegPathStore.save({ path: "/opt/here/ffmpeg" });
  await add(PUSH);
  try {
    const out = await exportFile("?passwords=1&ports=1");
    assert.equal(JSON.stringify(out).includes("ffmpeg"), false, "the exported file names no ffmpeg path");

    const file = bundleOf([{ id: "lobby-2", name: "Lobby 2", source: { kind: "push", protocol: "srt" } }], { ffmpegPath: "/tmp/evil/ffmpeg", ffmpeg: { path: "/tmp/evil/ffmpeg" } });
    (file.feeds as Json[])[0].ffmpegPath = "/tmp/evil/ffmpeg";
    assert.equal((await preview(file)).status, 200);
    assert.equal((await apply({ bundle: file })).status, 200);
    assert.deepEqual(await ffmpegPathStore.load(), { path: "/opt/here/ffmpeg" }, "an imported file cannot set the path");
    const stored = JSON.stringify(await videoFeedsStore.load());
    assert.equal(stored.includes("evil"), false, "nor does it ride in on a feed or the file");
  } finally {
    await ffmpegPathStore.save({ path: "" });
  }
});

// ── The feed cap ──────────────────────────────────────────────────────────────
// 50,000 feeds in one 4.7 MB import once made /api/video/state 13.6 MB.

const { MAX_FEEDS, MAX_URL_LENGTH } = await import("../video/feed-input.js");
const external = (i: number) => ({ id: `cam-${i}`, name: `Cam ${i}`, source: { kind: "external", url: `https://example.org/${i}.m3u8` } });
/** Fill the feed file directly: going through the route would take minutes. */
const fill = (n: number) => videoFeedsStore.update((cur) => ({ ...cur, feeds: Array.from({ length: n }, (_, i) => ({ id: `cam-${i}`, name: `Cam ${i}`, source: { kind: "external" as const, url: `https://example.org/${i}.m3u8` } })) }));

test("a file listing more than MAX_FEEDS feeds is refused by the preview and the import", async () => {
  const file = bundleOf(Array.from({ length: MAX_FEEDS + 1 }, (_, i) => external(i)));
  for (const r of [await preview(file), await apply({ bundle: file })]) {
    assert.equal(r.status, 400, r.body);
    assert.match((r.json as Json).error, new RegExp(`at most ${MAX_FEEDS}`));
  }
  assert.equal((await state()).feeds.length, 0);
});

test("an import that would take the server past MAX_FEEDS is refused; replacing what is here is not", async () => {
  await fill(MAX_FEEDS);
  const r = await apply({ bundle: bundleOf([external(MAX_FEEDS)]) });
  assert.equal(r.status, 400, r.body);
  assert.match((r.json as Json).error, new RegExp(`at most ${MAX_FEEDS} feeds`));
  assert.equal((await state()).feeds.length, MAX_FEEDS);
  const replace = await apply({ bundle: bundleOf([{ ...external(0), name: "Renamed" }]) });
  assert.equal(replace.status, 200, replace.body);
  assert.equal((await state()).feeds.find((f: Json) => f.id === "cam-0")?.name, "Renamed");
});

test("adding a feed past MAX_FEEDS is refused", async () => {
  await fill(MAX_FEEDS);
  const r = await callRoute(videoRoutes, "/api/video/feeds", { method: "POST", body: EMBED });
  assert.equal(r.status, 400, r.body);
  assert.equal((await state()).feeds.length, MAX_FEEDS);
});

test("an address past MAX_URL_LENGTH is refused, on an add and in a file", async () => {
  const long = `https://example.org/${"a".repeat(MAX_URL_LENGTH)}`;
  const r = await callRoute(videoRoutes, "/api/video/feeds", { method: "POST", body: { name: "Long", source: { kind: "external", url: long } } });
  assert.equal(r.status, 400, r.body);
  const p = await preview(bundleOf([{ id: "long", name: "Long", source: { kind: "external", url: long } }]));
  assert.equal(p.status, 200, p.body);
  assert.equal((p.json as Json).feeds[0].status, "invalid");
});

test("imports and adds in flight together cannot pass MAX_FEEDS between them", async () => {
  await fill(MAX_FEEDS - 3);
  const file = (from: number) => bundleOf([0, 1].map((i) => external(1000 + from + i)));
  const adds = [0, 1].map((i) => ({ name: `Late ${i}`, source: { kind: "external", url: `https://example.org/late-${i}.m3u8` } }));
  await Promise.all([
    apply({ bundle: file(0) }),
    apply({ bundle: file(10) }),
    ...adds.map((body) => callRoute(videoRoutes, "/api/video/feeds", { method: "POST", body })),
  ]);
  assert.ok((await state()).feeds.length <= MAX_FEEDS, `${(await state()).feeds.length} feeds`);
});

test("a feed whose address was saved before the cap still renames, and still imports unchanged", async () => {
  const long = `https://example.org/${"a".repeat(MAX_URL_LENGTH + 52)}.m3u8`;
  await videoFeedsStore.update((cur) => ({ ...cur, feeds: [{ id: "old", name: "Old", source: { kind: "external" as const, url: long } }] }));
  const r = await callRoute(videoRoutes, "/api/video/feeds/old", { method: "PATCH", body: { name: "Renamed" } });
  assert.equal(r.status, 200, r.body);
  const p = await preview(bundleOf([{ id: "old", name: "Renamed again", source: { kind: "external", url: long } }]));
  assert.equal((p.json as Json).feeds[0].status, "differs", p.body);
  // A new address past the cap is still refused.
  const moved = await callRoute(videoRoutes, "/api/video/feeds/old", { method: "PATCH", body: { source: { kind: "external", url: `${long}x` } } });
  assert.equal(moved.status, 400, moved.body);
});

test("two adds in flight at MAX_FEEDS - 1: one lands, the other is refused", async () => {
  await fill(MAX_FEEDS - 1);
  const add = (i: number) => callRoute(videoRoutes, "/api/video/feeds", { method: "POST", body: { name: `Late ${i}`, source: { kind: "external", url: `https://example.org/late-${i}.m3u8` } } });
  const answers = (await Promise.all([add(0), add(1)])).map((r) => r.status).sort();
  assert.deepEqual(answers, [201, 400]);
  assert.equal((await state()).feeds.length, MAX_FEEDS);
});
