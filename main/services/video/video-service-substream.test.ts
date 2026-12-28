// video-service-substream.test.ts — a pull feed's 720p address as the video
// service carries it: the relay path it gets, what a screen may ask of that
// path, and that its dial, B-frames and checks are its own and not the feed's.

import { strict as assert } from "node:assert";
import { afterEach, test, type TestContext } from "node:test";

import { captureConsole } from "../fixtures/capture-console.js";
import { fakeRelay } from "../fixtures/fake-relay.js";
import { FakeSupervisor } from "../fixtures/fake-supervisor.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { within } from "../fixtures/within.js";

tempDataDir("stage-video-substream-");

const { videoService, videoPollDeps, videoProbeDeps } = await import("./video-service.js");
const { DEFAULT_VIDEO_PORTS } = await import("../../types/video.js");
const { PULL_START_TIMEOUT_MS } = await import("./reconcile-plan.js");
type RelayFeed = import("./relay.js").RelayFeed;
type RelayPath = import("./relay.js").RelayPath;

videoPollDeps.inDemand = () => false;
videoProbeDeps.inDemand = () => false;

const MAIN = "rtsp://192.0.2.10:554/PGM";
const SUB = "rtsp://192.0.2.10:554/PGM2";
const made: string[] = [];
afterEach(async () => {
  await videoService.detachRelay();
  for (const id of made.splice(0)) await videoService.removeFeed(id);
});

async function addPull(name: string, source: Record<string, unknown> = {}): Promise<string> {
  const r = await videoService.addFeed({ name, source: { kind: "pull", url: MAIN, username: "admin", substreamUrl: SUB, ...source }, password: "p@ss" });
  assert.ok(r.ok, "expected the feed to be added");
  made.push(r.feed.id);
  return r.feed.id;
}
const viewOf = async (id: string) => (await videoService.state()).feeds.find((f) => f.id === id)!;
const path = (name: string, ready: boolean, width = 1280, height = 720): RelayPath => ({
  name,
  ready,
  readyTime: ready ? "T1" : null,
  source: ready ? { type: "rtspSource", id: "s1" } : null,
  video: ready ? { codec: "H264", width, height, profile: "High" } : null,
  readers: 0,
});
const poll = () => (videoService as unknown as { pollOnce(): Promise<void> }).pollOnce();
const idle = () => within(videoService.whenBackgroundIdle(), "the video service's background work to land");

/** A running relay that keeps what it was last given and answers `paths`. */
async function attached() {
  const rig = { given: [] as RelayFeed[], paths: [] as RelayPath[], supervisor: new FakeSupervisor() };
  videoService.attachRelay(
    fakeRelay({ reconcile: async (feeds) => void (rig.given = feeds), status: async () => rig.paths }),
    rig.supervisor as never,
    DEFAULT_VIDEO_PORTS,
    { on: false, why: null },
  );
  assert.equal(await videoService.reconcileRelay(), true);
  await videoService.whenPollsIdle();
  return rig;
}

test("the relay is given the 720p address as a path of its own, with the feed's login, and screens may read it", async () => {
  const id = await addPull("Program");
  const rig = await attached();
  assert.deepEqual(rig.given, [
    { id, kind: "pull", source: "rtsp://admin:p%40ss@192.0.2.10:554/PGM" },
    { id: `${id}_720p`, kind: "pull", source: "rtsp://admin:p%40ss@192.0.2.10:554/PGM2" },
  ]);
  assert.deepEqual((await viewOf(id)).substream?.play, { via: "relay", whep: `/video/${id}_720p/whep`, hls: `/video/${id}_720p/index.m3u8` });
  for (const kind of ["whep", "hls"] as const) {
    const target = videoService.relayTarget(`${id}_720p`, kind);
    assert.ok("host" in target, kind);
    assert.equal(target.owner, `${id}_720p`, "a request for 720p must not count as a dial of the full stream");
  }
  assert.deepEqual(videoService.relayTarget(`${id}_720p`, "whip"), { refuse: 404 });
});

test("a feed whose id is as long as one gets still plays at 720p", async () => {
  const id = await addPull("a".repeat(60));
  await attached();
  assert.ok("host" in videoService.relayTarget(`${id}_720p`, "whep"), id);
});

test("a feed with no 720p address has no such path, and losing the address takes the path away", async () => {
  const id = await addPull("Plain", { substreamUrl: "" });
  const rig = await attached();
  assert.deepEqual(rig.given.map((f) => f.id), [id]);
  assert.equal((await viewOf(id)).substream, undefined);
  assert.deepEqual(videoService.relayTarget(`${id}_720p`, "whep"), { refuse: 404 });

  const source = { kind: "pull", url: MAIN, username: "admin" };
  await videoService.updateFeed(id, { source: { ...source, substreamUrl: SUB } });
  assert.deepEqual(rig.given.map((f) => f.id), [id, `${id}_720p`]);
  await videoService.updateFeed(id, { source });
  assert.deepEqual(rig.given.map((f) => f.id), [id]);
});

test("a 720p address that does not answer is offline on its own and logged once, while the feed stays live", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000_000 });
  const lines = captureConsole(t, "log", "warn");
  const id = await addPull("Down");
  const rig = await attached();
  rig.paths = [path(id, true, 1920, 1080), path(`${id}_720p`, false)];
  await poll();
  assert.equal((await viewOf(id)).substream?.status.state, "standby");

  videoService.markRequested(`${id}_720p`);
  t.mock.timers.tick(PULL_START_TIMEOUT_MS);
  await poll();
  await poll();
  const view = await viewOf(id);
  assert.equal(view.substream?.status.state, "offline");
  assert.equal(view.status.state, "live");
  assert.equal(lines.filter((l) => /Down at 720p: nothing from rtsp:\/\/192\.0\.2\.10:554\/PGM2/.test(l)).length, 1);

  // A corrected address starts clean: the old one's failure is not its own.
  await videoService.updateFeed(id, { source: { kind: "pull", url: MAIN, username: "admin", substreamUrl: `${SUB}b` } });
  rig.paths = [path(id, true, 1920, 1080), path(`${id}_720p`, false)];
  await poll();
  const after = await viewOf(id);
  assert.equal(after.substream?.status.state, "standby");
  assert.equal(after.status.state, "live", "the full stream's own state is not forgotten with it");
});

test("B-frames on the 720p stream delay that stream alone", async (t: TestContext) => {
  const lines = captureConsole(t, "log");
  const id = await addPull("Frames");
  const rig = await attached();
  rig.paths = [path(id, true, 1920, 1080), path(`${id}_720p`, true)];
  await poll();
  rig.supervisor.emit("line", `[WebRTC] [session ab12] is reading from path '${id}_720p'`);
  rig.supervisor.emit("line", "[WebRTC] [session ab12] closed: WebRTC doesn't support H264 streams with B-frames");
  await idle();
  const view = await viewOf(id);
  assert.deepEqual([view.status.state, view.substream?.status.state], ["live", "delayed"]);
  assert.equal(lines.filter((l) => l.startsWith("[video] Frames at 720p sends B-frames")).length, 1);
});

test("the camera check asks both addresses and answers for each, with the feed's login", async () => {
  const saved = { ...videoProbeDeps };
  const id = await addPull("Checked");
  const asked: string[] = [];
  videoProbeDeps.probe = async (target) => {
    asked.push(`${target.username}:${target.password} ${target.url}`);
    return target.url === SUB ? { state: "ready", codec: "H264", width: 1280, height: 720 } : { state: "ready", codec: "H264", width: 1920, height: 1080 };
  };
  try {
    videoService.setVideoEnabled(true);
    videoProbeDeps.inDemand = () => true;
    videoService.subscriptionsChanged();
    await within(videoService.whenProbesIdle(), "the camera-check round to land");
    assert.deepEqual(asked.sort(), [`admin:p@ss ${MAIN}`, `admin:p@ss ${SUB}`]);
    const { feeds } = videoService.probeState();
    assert.deepEqual([feeds[id]?.height, feeds[`${id}_720p`]?.height], [1080, 720]);
  } finally {
    videoProbeDeps.inDemand = () => false;
    videoService.subscriptionsChanged();
    Object.assign(videoProbeDeps, saved);
    videoService.setVideoEnabled(false);
  }
});
