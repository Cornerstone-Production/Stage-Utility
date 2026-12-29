// What the video service remembers about a feed has three lifetimes: one relay
// process (forgotten on every supervisor status change), one attached relay
// (forgotten on detach, on top of the process's), and one feed (forgotten when
// it is removed). Each test fills every fact of one lifetime, ends that
// lifetime, and reads each fact back through what an operator or a screen
// sees: state(), relayTarget(), which cameras a check round asks, and the log.
// No private field is read, so these hold whatever the facts are stored in.
//
// Some resets cannot be seen from outside one at a time, only with their pair:
// when a request first went unanswered (markRequested() starts it afresh once
// the request itself is forgotten), and when a pending B-frames mark went
// pending (read only while the mark is pending). Three cannot be seen at all,
// so nothing here pins them: the failed `-listen` paths (relayTarget() refuses
// on the reconciled set first, and every reconcile that refills one refills
// both), and whether the version was announced on detach (attachRelay() sets
// it before anything reads it).

import { strict as assert } from "node:assert";
import { afterEach, test, type TestContext } from "node:test";

import { recordConsole } from "../fixtures/console-record.js";
import { within } from "../fixtures/within.js";
import { FakeSupervisor } from "../fixtures/fake-supervisor.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-video-lifetimes-");
const { videoService, videoPollDeps, videoProbeDeps, RELAY_BOOT_GRACE_MS } = await import("./video-service.js");
const { PULL_START_TIMEOUT_MS } = await import("./reconcile-plan.js");
const { fakeRelay } = await import("../fixtures/fake-relay.js");
const { DEFAULT_VIDEO_PORTS } = await import("../../types/video.js");
type RelayPath = import("./relay.js").RelayPath;
type VideoRelay = import("./relay.js").VideoRelay;
type RelaySupervisorLike = import("./video-service.js").RelaySupervisorLike;

// No real ffmpeg is ever looked for: every feed here has no audio to convert,
// and a finder that only refuses stands in case one is asked anyway.
videoService.useFfmpegFinder({
  find: async () => ({ ok: false, reason: "no ffmpeg in this test", detail: "stub", hint: "" }),
  reset: () => {},
});

videoPollDeps.inDemand = () => false; // no poll timer: every poll below is called by hand

// Camera checks run only inside askedInACheck(), and never reach a camera: the
// probe records the address it was given and answers "busy", which changes nothing.
const asked: string[] = [];
videoProbeDeps.inDemand = () => false;
videoProbeDeps.setInterval = () => ({}) as NodeJS.Timeout;
videoProbeDeps.clearInterval = () => {};
videoProbeDeps.probe = async (target) => {
  asked.push(target.url);
  return { state: "busy" };
};
videoService.setVideoEnabled(true);

/** Whether one camera-check round asks this feed's camera: it skips one the
 *  relay may be dialling, which is a request made recently. */
async function askedInACheck(name: string): Promise<boolean> {
  asked.length = 0;
  videoProbeDeps.inDemand = () => true;
  videoService.subscriptionsChanged();
  await within(videoService.whenProbesIdle(), "the camera-check round to land");
  videoProbeDeps.inDemand = () => false;
  videoService.subscriptionsChanged();
  return asked.includes(addressOf(name));
}
const made: string[] = [];
afterEach(async () => {
  await videoService.detachRelay();
  for (const id of made.splice(0)) await videoService.removeFeed(id);
});

const NOT_GIVEN = { refuse: 503, error: "The video relay has not been given this feed yet" };
const RECONCILE_FAILED = /could not reconcile the relay/;

const attach = (relay: VideoRelay, supervisor: RelaySupervisorLike) =>
  videoService.attachRelay(relay, supervisor, DEFAULT_VIDEO_PORTS, { on: false, why: null });
const pollOnce = () => (videoService as unknown as { pollOnce(): Promise<void> }).pollOnce();
const backgroundIdle = () => within(videoService.whenBackgroundIdle(), "the video service's background work to land");

const ready = (name: string, readyTime: string): RelayPath => ({
  name,
  ready: true,
  readyTime,
  source: { type: "rtspSource", id: "s1" },
  video: { codec: "H264", width: 1920, height: 1080, profile: "High" },
  readers: 1,
});
const notReady = (name: string): RelayPath => ({ name, ready: false, readyTime: null, source: null, video: null, readers: 0 });

const addressOf = (name: string) => `rtsp://${name.toLowerCase().replace(/[^a-z]+/g, "-")}.example.com/s`;

async function pullFeed(name: string): Promise<string> {
  const result = await videoService.addFeed({ name, source: { kind: "pull", url: addressOf(name), username: "" } });
  assert.ok(result.ok, `could not add ${name}`);
  const { id } = (result as { feed: { id: string } }).feed;
  made.push(id);
  return id;
}

/** A relay whose poll answer and reconcile outcome the test sets as it goes. */
function controlledRelay() {
  const control = { paths: [] as RelayPath[], pollFails: false, reconcileFails: false };
  const relay = fakeRelay({
    status: async () => {
      if (control.pollFails) throw new Error("connect ECONNREFUSED");
      return control.paths;
    },
    reconcile: async () => {
      if (control.reconcileFails) throw new Error("the relay API refused the change");
    },
  });
  return { relay, control };
}

/** The relay's own log of a WebRTC reader closing a feed for B-frames. */
function closeForBFrames(supervisor: FakeSupervisor, feedId: string, session: string): void {
  supervisor.emit("line", `[WebRTC] [session ${session}] is reading from path '${feedId}'`);
  supervisor.emit("line", `[WebRTC] [session ${session}] closed: WebRTC doesn't support H264 streams with B-frames`);
}

async function statusOf(id: string) {
  return (await videoService.state()).feeds.find((f) => f.id === id)?.status;
}

const bframesLines = (lines: string[], name: string) => lines.filter((l) => l.startsWith(`[video] ${name} sends B-frames`));

function respawn(supervisor: FakeSupervisor, state: "running" | "starting"): void {
  supervisor.current = state === "running" ? { state, since: Date.now() } : { state };
  supervisor.emit("status", supervisor.current);
}

function startClock(t: TestContext): void {
  // Far enough from the supervisor's `since: 1` that a failed poll is news.
  t.mock.timers.enable({ apis: ["Date"], now: 1 + RELAY_BOOT_GRACE_MS * 100 });
}

test("a status change starts the process facts afresh, keeps B-frames marks, and keeps the last paths only into running", async (t) => {
  startClock(t);
  const dial = await pullFeed("Lifetime dial cam");
  const marked = await pullFeed("Lifetime marked cam");
  const kept = await pullFeed("Lifetime kept cam");
  const dropped = await pullFeed("Lifetime dropped cam");
  const { relay, control } = controlledRelay();
  const supervisor = new FakeSupervisor();
  attach(relay, supervisor);
  const said = recordConsole(t);

  // Fill every fact of the first process.
  assert.equal(await videoService.reconcileRelay(), true); // given every feed, and has answered
  await videoService.whenPollsIdle();
  control.paths = [notReady(dial), ready(marked, "T1"), ready(kept, "T2"), ready(dropped, "T3")];
  await pollOnce(); // polled since running
  assert.equal("refuse" in videoService.relayTarget(dial, "whep"), false, "sanity: the first process was given the feed");
  closeForBFrames(supervisor, marked, "aa000001");
  await backgroundIdle();
  assert.equal(bframesLines(said.text("log", "warn"), "Lifetime marked cam").length, 1, "sanity: the mark is bound and announced");
  videoService.markRequested(dial);
  t.mock.timers.tick(PULL_START_TIMEOUT_MS);
  await pollOnce();
  assert.equal((await statusOf(dial))?.state, "offline", "sanity: the dial ran out against the first process");
  control.pollFails = true;
  await pollOnce();
  control.pollFails = false;
  assert.equal((await videoService.state()).relay.state, "failing", "sanity: the first process stopped answering");

  // A crash and respawn on the same supervisor.
  respawn(supervisor, "running");
  await backgroundIdle();

  assert.equal((await videoService.state()).relay.state, "running", "a not-answering verdict carried into the new process");
  assert.equal((await statusOf(dial))?.state, "standby", "the new process read as polled before any poll reached it");
  assert.deepEqual(videoService.relayTarget(dial, "whep"), NOT_GIVEN, "the new process was taken as given feeds only the old one had");
  assert.equal(await askedInACheck("Lifetime dial cam"), true, "a request made to the old process kept the camera check off the feed");
  control.reconcileFails = true;
  assert.equal(await videoService.reconcileRelay(), false);
  assert.equal(said.text("log", "warn").filter((l) => RECONCILE_FAILED.test(l)).length, 0, "the new process was taken as having answered, so its first boot-time reconcile failure was logged");
  control.reconcileFails = false;

  control.paths = [notReady(dial), ready(marked, "T1")];
  await pollOnce();
  assert.equal((await statusOf(dial))?.state, "standby", "a request made to the old process counted against the new one");
  assert.equal((await statusOf(marked))?.state, "delayed", "a bound B-frames mark is kept through a respawn");
  assert.equal(bframesLines(said.text("log", "warn"), "Lifetime marked cam").length, 1, "the kept mark is not announced again");

  // Into running, the last paths are kept: a B-frames close binds at once.
  control.paths = [ready(kept, "T2"), ready(dropped, "T3")];
  await pollOnce();
  respawn(supervisor, "running");
  await backgroundIdle();
  closeForBFrames(supervisor, kept, "aa000002");
  await backgroundIdle();
  assert.equal(bframesLines(said.text("log", "warn"), "Lifetime kept cam").length, 1, "a respawn into running dropped the last paths");

  // Into anything else, they are dropped: the same close waits for a ready poll.
  respawn(supervisor, "starting");
  await backgroundIdle();
  closeForBFrames(supervisor, dropped, "aa000003");
  await backgroundIdle();
  assert.equal(bframesLines(said.text("log", "warn"), "Lifetime dropped cam").length, 0, "a status that is not running kept the last paths");
});

test("a detach starts both the process facts and the attachment's facts afresh", async (t) => {
  startClock(t);
  const dial = await pullFeed("Detach dial cam");
  const marked = await pullFeed("Detach marked cam");
  const pending = await pullFeed("Detach pending cam");
  const first = controlledRelay();
  const supervisor1 = new FakeSupervisor();
  attach(first.relay, supervisor1);
  const said = recordConsole(t);

  // Fill every fact of the first attachment, and of its process.
  assert.equal(await videoService.reconcileRelay(), true);
  await videoService.whenPollsIdle();
  first.control.paths = [notReady(dial), ready(marked, "T1"), notReady(pending)];
  await pollOnce();
  closeForBFrames(supervisor1, marked, "bb000001");
  closeForBFrames(supervisor1, pending, "bb000002");
  await backgroundIdle();
  assert.equal(bframesLines(said.text("log", "warn"), "Detach marked cam").length, 1, "sanity: one mark bound");
  assert.equal(bframesLines(said.text("log", "warn"), "Detach pending cam").length, 0, "sanity: the other pending");
  videoService.markRequested(dial);
  t.mock.timers.tick(PULL_START_TIMEOUT_MS);
  await pollOnce();
  assert.equal((await statusOf(dial))?.state, "offline", "sanity: the dial ran out");
  first.control.reconcileFails = true;
  assert.equal(await videoService.reconcileRelay(), false);
  assert.equal(said.text("log", "warn").filter((l) => RECONCILE_FAILED.test(l)).length, 1, "sanity: the first relay's reconcile outage is open");
  first.control.pollFails = true;
  await pollOnce();
  assert.equal((await videoService.state()).relay.state, "failing", "sanity: the first relay stopped answering");
  videoService.setPreAttachStatus({ state: "starting", version: null }); // relay-lifecycle's, set while attached

  await videoService.detachRelay();
  assert.deepEqual((await videoService.state()).relay, { state: "off" }, "a detach reported a status set while the relay was attached");

  // A different relay, just started.
  const second = controlledRelay();
  second.control.reconcileFails = true;
  const supervisor2 = new FakeSupervisor();
  supervisor2.current = { state: "running", since: Date.now() };
  attach(second.relay, supervisor2);
  await backgroundIdle();

  assert.equal((await videoService.state()).relay.state, "running", "a not-answering verdict carried into the next relay");
  assert.equal((await statusOf(dial))?.state, "standby", "the next relay read as polled before any poll reached it");
  assert.deepEqual(videoService.relayTarget(dial, "whep"), NOT_GIVEN, "the next relay was taken as given feeds only the old one had");
  assert.equal(await askedInACheck("Detach dial cam"), true, "a request made to the old relay kept the camera check off the feed");
  assert.equal(await videoService.reconcileRelay(), false);
  assert.equal(said.text("log", "warn").filter((l) => RECONCILE_FAILED.test(l)).length, 1, "the next relay was taken as having answered, so its boot-time reconcile failure was logged");
  t.mock.timers.tick(RELAY_BOOT_GRACE_MS);
  assert.equal(await videoService.reconcileRelay(), false);
  assert.equal(said.text("log", "warn").filter((l) => RECONCILE_FAILED.test(l)).length, 2, "the next relay's first reconcile failure was swallowed as a repeat of the old relay's");

  second.control.paths = [notReady(dial), ready(marked, "T1"), ready(pending, "T2")];
  await pollOnce();
  assert.equal((await statusOf(dial))?.state, "standby", "a request made to the old relay counted against the next one");
  assert.equal((await statusOf(marked))?.state, "live", "a bound B-frames mark outlived its relay");
  assert.equal((await statusOf(pending))?.state, "live", "a pending B-frames mark bound to the next relay's session");
  assert.equal(bframesLines(said.text("log", "warn"), "Detach pending cam").length, 0, "a pending mark from the old relay was announced");
  closeForBFrames(supervisor2, marked, "bb000003");
  await backgroundIdle();
  assert.equal(bframesLines(said.text("log", "warn"), "Detach marked cam").length, 2, "the next relay's B-frames close was taken as already announced");

  // The last paths, on their own: a ready path, a detach, and a B-frames close
  // on the next relay before it is polled waits for a ready poll of its own.
  second.control.paths = [ready(dial, "T3")];
  await pollOnce();
  await videoService.detachRelay();
  const supervisor3 = new FakeSupervisor();
  attach(controlledRelay().relay, supervisor3);
  closeForBFrames(supervisor3, dial, "bb000004");
  await backgroundIdle();
  assert.equal(bframesLines(said.text("log", "warn"), "Detach dial cam").length, 0, "the old relay's last paths outlived it, so a mark bound to a session never seen");
});

test("a feed removed and added again under the same id carries nothing from its first life", async (t) => {
  startClock(t);
  const name = "Second life cam";
  const { relay, control } = controlledRelay();
  const supervisor = new FakeSupervisor();
  attach(relay, supervisor);
  // No reconcile succeeds, so nothing polls between the remove and the re-add:
  // what the feed reads then is what the service kept, not a fresh answer.
  control.reconcileFails = true;
  const said = recordConsole(t);
  const liveLines = () => said.text("log", "warn").filter((l) => l.startsWith(`[video] ${name} is live`));
  const dialLines = () => said.text("log", "warn").filter((l) => l.startsWith(`[video] ${name}: nothing from`));

  // First life, the picture side: live, seen, a bound mark, a proxy outage.
  let id = await pullFeed(name);
  control.paths = [ready(id, "T1")];
  await pollOnce();
  closeForBFrames(supervisor, id, "cc000001");
  await backgroundIdle();
  assert.equal((await statusOf(id))?.state, "delayed", "sanity: the mark is bound");
  assert.equal(liveLines().length, 1, "sanity: the first life went live");
  assert.equal(videoService.proxyOutage.fail(id, "proxy", Date.now()).log, true, "sanity: the proxy outage opens");

  await videoService.removeFeed(id);
  made.splice(made.indexOf(id), 1);
  assert.equal(await pullFeed(name), id, "sanity: the same name mints the same id");

  assert.deepEqual(await statusOf(id), { state: "offline", lastSeenAt: null }, "the re-added feed read the first life's path or last-seen time");
  assert.equal(videoService.proxyOutage.fail(id, "proxy", Date.now()).log, true, "the re-added feed's first proxy failure was swallowed as a repeat");
  await pollOnce();
  assert.equal((await statusOf(id))?.state, "live", "the re-added feed read the first life's B-frames mark");
  assert.equal(liveLines().length, 2, "the re-added feed going live was taken as no change");
  closeForBFrames(supervisor, id, "cc000002");
  await backgroundIdle();
  assert.equal(bframesLines(said.text("log", "warn"), name).length, 2, "the re-added feed's B-frames close was taken as already announced");

  // First life, the dial side: a request run out, a dial outage open, a mark pending.
  await videoService.removeFeed(id);
  made.splice(made.indexOf(id), 1);
  id = await pullFeed(name);
  control.paths = [notReady(id)];
  await pollOnce();
  videoService.markRequested(id);
  t.mock.timers.tick(PULL_START_TIMEOUT_MS);
  await pollOnce();
  assert.equal(dialLines().length, 1, "sanity: the dial failure is logged");
  closeForBFrames(supervisor, id, "cc000003");
  await backgroundIdle();

  await videoService.removeFeed(id);
  made.splice(made.indexOf(id), 1);
  assert.equal(await pullFeed(name), id);

  // The first life's request, PULL_START_TIMEOUT_MS old, would still be recent (RECENT_REQUEST_MS).
  assert.equal(await askedInACheck(name), true, "the first life's request kept the camera check off the re-added feed");
  await pollOnce();
  assert.equal((await statusOf(id))?.state, "standby", "the first life's request counted against the re-added feed");
  videoService.markRequested(id);
  t.mock.timers.tick(PULL_START_TIMEOUT_MS);
  await pollOnce();
  assert.equal(dialLines().length, 2, "the re-added feed's first dial failure was swallowed as a repeat");
  control.paths = [ready(id, "T9")];
  await pollOnce();
  assert.equal((await statusOf(id))?.state, "live", "the first life's pending B-frames mark bound to the re-added feed");
  assert.equal(bframesLines(said.text("log", "warn"), name).length, 2, "the first life's pending mark was announced on the re-added feed");
});
