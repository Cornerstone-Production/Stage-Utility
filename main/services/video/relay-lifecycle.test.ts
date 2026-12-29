// relay-lifecycle.test.ts — the relay's start/stop sequence, driven entirely
// through fakes: no real download, no real port bind, no real child process.
// ensureBinary/busyPorts/the supervisor/the relay are all injected, so the
// only real I/O anywhere in this file is a config file written under a
// throwaway STAGE_UTILITY_DATA — the same tmp dir every other video test
// under this directory writes to.

import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { recordConsole } from "../fixtures/console-record.js";
import { until, within } from "../fixtures/within.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-relay-lifecycle-");

const { RelayLifecycle, relayConnectionState, REAL_DEPS } = await import("./relay-lifecycle.js");
const { relayDir } = await import("./acquire.js");
const { videoService } = await import("./video-service.js");
const { videoFeedsStore, loadFeedsFile: loadRealFeedsFile } = await import("./feed-store.js");
const { restartDelayMs } = await import("./supervisor.js");
const { DEFAULT_VIDEO_PORTS } = await import("../../types/video.js");
const { fakeRelay } = await import("../fixtures/fake-relay.js");

type RelayLifecycleDeps = import("./relay-lifecycle.js").RelayLifecycleDeps;
type RelayLifecycleSupervisor = import("./relay-lifecycle.js").RelayLifecycleSupervisor;
type SupervisorStatus = import("./supervisor.js").SupervisorStatus;
type LeftoverResult = import("./supervisor.js").LeftoverResult;
type VideoFeed = import("../../types/video.js").VideoFeed;

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A busy port's holder, as port-holder.ts reports one. */
const OBS_STUDIO = { kind: "process" as const, program: "OBS Studio", pid: 812 };

/** The start sequence's first-ever secretsStore call generates an encryption key
 *  (real crypto), and a single settle() is not always enough past that. */
const waitUntil = (predicate: () => boolean, timeoutMs = 2000): Promise<void> =>
  until(predicate, "the relay lifecycle's condition", timeoutMs);

/** The lifecycle's chain, readiness ticks and the publishes they set off have
 *  all landed. Bounded: a step that never finishes fails the test that waited
 *  on it, rather than hanging the suite. */
const idle = (lifecycle: InstanceType<typeof RelayLifecycle>) => within(lifecycle.whenIdle(), "the relay lifecycle to go idle");

class FakeSupervisor extends EventEmitter implements RelayLifecycleSupervisor {
  current: SupervisorStatus = { state: "off" };
  ver: string | null = null;
  startCalls: { binary: string; configPath: string; beforeRespawn?: () => Promise<void> }[] = [];
  stopCalls = 0;
  /** One real supervisor.stop() (or makeRelay/attachRelay) throwing is
   *  not a hypothetical — a leftover-kill EPERM, say — and every caller's
   *  own reaction to it is what the tests using this guard. */
  stopRejectsOnce = false;
  status(): SupervisorStatus {
    return this.current;
  }
  version(): string | null {
    return this.ver;
  }
  setStatus(s: SupervisorStatus): void {
    this.current = s;
    this.emit("status", s);
  }
  async start(binary: string, configPath: string, beforeRespawn?: () => Promise<void>): Promise<void> {
    this.startCalls.push({ binary, configPath, beforeRespawn });
    this.setStatus({ state: "running", since: Date.now() });
  }
  async stop(): Promise<void> {
    this.stopCalls++;
    if (this.stopRejectsOnce) {
      this.stopRejectsOnce = false;
      throw new Error("stop blew up");
    }
    this.setStatus({ state: "off" });
  }
}

/** Every fake, with an ORDER log shared across all of them — what the
 *  start-sequence test needs proof of. */
function makeDeps(overrides: Partial<RelayLifecycleDeps> = {}): {
  deps: RelayLifecycleDeps;
  order: string[];
  supervisors: FakeSupervisor[];
} {
  const order: string[] = [];
  const supervisors: FakeSupervisor[] = [];
  const deps: RelayLifecycleDeps = {
    loadFeedsFile: loadRealFeedsFile,
    ensureBinary: async () => {
      order.push("ensureBinary");
      return { ok: true, path: "/fake/mediamtx" };
    },
    busyPorts: async () => {
      order.push("busyPorts");
      return [];
    },
    // No usable ffmpeg here, so no RTSP listener: the tests that care say so.
    listenCapable: async () => false,
    stopLeftover: async (): Promise<LeftoverResult> => {
      order.push("stopLeftover");
      return { kind: "none" };
    },
    makeSupervisor: () => {
      const s = new FakeSupervisor();
      supervisors.push(s);
      return s;
    },
    makeRelay: () =>
      fakeRelay({ reconcile: async () => {
        order.push("reconcile");
      } }),
    ...overrides,
  };
  return { deps, order, supervisors };
}

async function setRelayFeeds(count: number, kind: "pull" | "push" = "push"): Promise<void> {
  const feeds: VideoFeed[] = [];
  for (let i = 0; i < count; i++) {
    feeds.push({
      id: `f${i}`,
      name: `Feed ${i}`,
      source: kind === "pull" ? { kind: "pull", url: `rtsp://192.0.2.${i}/s`, username: "" } : { kind: "push", protocol: "rtmp" },
    });
  }
  await videoFeedsStore.update((current) => ({ ...current, feeds }));
}

let active: InstanceType<typeof RelayLifecycle> | null = null;

function activate(lifecycle: InstanceType<typeof RelayLifecycle>): InstanceType<typeof RelayLifecycle> {
  active = lifecycle;
  videoService.setFeedsChangedListener(() => lifecycle.feedsChanged());
  videoService.setPortsChangedListener(() => lifecycle.portsChanged());
  videoService.setListenCapabilityListener(() => lifecycle.listenCapabilityChanged());
  videoService.setRelayStatusListener((relay) => lifecycle.handleRelayStatus(relay));
  videoService.setRelayProcessListener((status) => lifecycle.handleSupervisorStatus(status));
  return lifecycle;
}

beforeEach(async () => {
  await setRelayFeeds(0);
});

afterEach(async () => {
  if (active) active.setEnabled(false);
  await settle();
  active = null;
  videoService.setFeedsChangedListener(null);
  videoService.setPortsChangedListener(null);
  videoService.setListenCapabilityListener(null);
  videoService.setRelayStatusListener(null);
  videoService.setRelayProcessListener(null);
  await videoService.detachRelay();
  videoService.setPreAttachStatus(null);
  await setRelayFeeds(0);
  await videoFeedsStore.update((current) => ({ ...current, ports: DEFAULT_VIDEO_PORTS }));
});

// ── 1. The relay runs exactly when enabled AND at least one relay feed exists,
//       and every public entry point returns AT ONCE (never awaits the start
//       sequence) ──────────────────────────────────────────────────────────

test("setEnabled/feedsChanged/portsChanged return void — a caller can never be made to wait on the start sequence", async () => {
  const { deps } = makeDeps({ ensureBinary: () => new Promise(() => {}) }); // never resolves
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  const returned = lifecycle.setEnabled(true);
  assert.equal(returned, undefined, "setEnabled must return void, not a Promise a caller could await");
  // The test function itself returning proves nothing hung, even with
  // ensureBinary held forever.
});

test("a held ensureBinary never blocks the caller — work still starts in the background", async () => {
  let ensureBinaryCalls = 0;
  let resolveEnsure!: () => void;
  const held = new Promise<void>((resolve) => (resolveEnsure = resolve));
  const { deps, supervisors } = makeDeps({
    ensureBinary: async () => {
      ensureBinaryCalls++;
      await held;
      return { ok: true, path: "/fake/mediamtx" };
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => ensureBinaryCalls > 0);
  assert.equal(supervisors.length, 0, "nothing should have started yet — ensureBinary is still held");
  resolveEnsure();
  await waitUntil(() => supervisors.length > 0);
});

test("enabling with no relay feeds starts nothing", async () => {
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  lifecycle.setEnabled(true);
  await idle(lifecycle);
  assert.equal(supervisors.length, 0, "a supervisor was created with no relay feed to serve");
  assert.equal((await videoService.state()).relay.state, "off");
});

test("adding the first relay feed starts it", async () => {
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  lifecycle.setEnabled(true);
  await idle(lifecycle);
  assert.equal(supervisors.length, 0);

  await setRelayFeeds(1);
  lifecycle.feedsChanged();
  await waitUntil(() => supervisors.length > 0);
  assert.equal(supervisors[0]!.startCalls.length, 1);
  assert.equal((await videoService.state()).relay.state, "running");
});

test("removing the last relay feed stops it", async () => {
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);

  await setRelayFeeds(0);
  lifecycle.feedsChanged();
  await waitUntil(() => supervisors[0]!.stopCalls > 0);
  assert.equal((await videoService.state()).relay.state, "off");
});

test("disabling stops it, even with relay feeds still present", async () => {
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(2);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);

  lifecycle.setEnabled(false);
  await waitUntil(() => supervisors[0]!.stopCalls > 0);
  assert.equal((await videoService.state()).relay.state, "off");
});

test("enabling with a relay feed already present starts it", async () => {
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1, "pull");
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);
  assert.equal((await videoService.state()).relay.state, "running");
});

// ── 2. The start sequence, in order, and the config file it writes ────────

test("ensureBinary, then busyPorts, then the config file (0o600, real publish users), then supervisor.start, then attachRelay, then reconcile once running", async () => {
  const { deps, order, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => order.includes("reconcile"));

  const supervisor = supervisors[0]!;
  assert.equal(supervisor.startCalls[0]!.binary, "/fake/mediamtx");
  assert.match(supervisor.startCalls[0]!.configPath, /mediamtx\.yml$/);

  const configPath = supervisor.startCalls[0]!.configPath;
  const configRaw = await fs.readFile(configPath, "utf8");
  const config = JSON.parse(configRaw) as {
    rtmpAddress: string;
    webrtcAdditionalHosts: string[];
    authInternalUsers: { user: string; permissions: { action: string; path: string }[] }[];
  };
  assert.equal(config.rtmpAddress, `:${DEFAULT_VIDEO_PORTS.rtmp}`, "the config was not built from the current ports");
  assert.ok(config.webrtcAdditionalHosts[0], "the config carries no lanIp at all");
  // publishUsers(feeds): the fixed reader, plus one "video" user per push
  // feed, permissioned to publish exactly that feed's own path.
  const publishers = config.authInternalUsers.filter((u) => u.permissions.some((p) => p.action === "publish"));
  assert.deepEqual(publishers.map((u) => u.permissions[0]!.path), ["f0"], "the config's publish users do not match the feed list");

  const stat = await fs.stat(configPath);
  assert.equal(stat.mode & 0o777, 0o600, "the config holds every push feed's live publish password in the clear");

  assert.deepEqual(order, ["ensureBinary", "stopLeftover", "busyPorts", "reconcile"], "the start sequence ran out of order");
  assert.equal((await videoService.state()).relay.state, "running");
});

test("every start makes a fresh API password: in the config's API user, and handed to the relay client", async () => {
  const handed: string[] = [];
  const { deps, supervisors } = makeDeps({
    makeRelay: (_port, apiPassword) => {
      handed.push(apiPassword);
      return fakeRelay();
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  const apiUserIn = async (configPath: string) => {
    const config = JSON.parse(await fs.readFile(configPath, "utf8")) as {
      authInternalUsers: { user: string; pass: string; ips: string[]; permissions: { action: string }[] }[];
    };
    const withApi = config.authInternalUsers.filter((u) => u.permissions.some((p) => p.action === "api"));
    assert.equal(withApi.length, 1, "exactly one user may use the relay's API");
    assert.deepEqual(withApi[0]!.ips, ["127.0.0.1", "::1"]);
    return withApi[0]!.pass;
  };

  lifecycle.setEnabled(true);
  await waitUntil(() => handed.length === 1);
  const first = await apiUserIn(supervisors[0]!.startCalls[0]!.configPath);
  assert.equal(first, handed[0], "the relay client must authenticate with the password its relay was started with");
  assert.ok(first.length >= 24, `a guessable API password: ${first}`);

  lifecycle.setEnabled(false);
  await waitUntil(() => videoService.current().relay.state === "off");
  lifecycle.setEnabled(true);
  await waitUntil(() => handed.length === 2);
  const second = await apiUserIn(supervisors[1]!.startCalls[0]!.configPath);
  assert.equal(second, handed[1]);
  assert.notEqual(second, first, "a new relay start must not reuse the last start's API password");
});

test("the supervisor is handed a rewrite for every respawn: the feeds and push passwords as they are by then, the same API password", async () => {
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1); // push feed f0
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);
  const { configPath, beforeRespawn } = supervisors[0]!.startCalls[0]!;
  assert.ok(beforeRespawn, "start() must be handed a way to rewrite the config before a respawn");
  type Config = { authInternalUsers: { user: string; pass: string; permissions: { action: string; path: string }[] }[] };
  const read = async () => JSON.parse(await fs.readFile(configPath, "utf8")) as Config;
  const pushPass = (c: Config) => c.authInternalUsers.find((u) => u.permissions.some((p) => p.action === "publish" && p.path === "f0"))?.pass;
  const apiPass = (c: Config) => c.authInternalUsers.find((u) => u.permissions.some((p) => p.action === "api"))?.pass;
  const before = await read();

  const rotated = await videoService.newPushPassword("f0");
  assert.ok(rotated);
  await beforeRespawn();
  const after = await read();
  assert.equal(pushPass(after), rotated.password, "a respawn must start from the password rotated since the last start");
  assert.notEqual(pushPass(after), pushPass(before));
  assert.equal(apiPass(after), apiPass(before), "the API password stays the one the relay client was handed");
  assert.equal((await fs.stat(configPath)).mode & 0o777, 0o600);
});

// A relay left running when the server itself was killed holds every relay
// port. The leftover is stopped BEFORE the port check, or the check finds
// the relay's own ports taken — by the relay — and fails every retry, never
// reaching the supervisor that would have stopped it.
// A checksum failure names the file, both hashes and where to place the
// archive by hand — well past scrub()'s default 200 characters, which cut the
// line off mid-path and mid-hash.
test("a long pre-launch failure reaches the log whole: path, both hashes, where to place it", async (t: TestContext) => {
  const said = recordConsole(t);
  const downloads = path.join(TMP, "video-relay", "downloads");
  const reason =
    `hand-placed archive at ${path.join(downloads, "mediamtx_v1.21.1_linux_arm64.tar.gz")} does not match the pinned checksum ` +
    `(expected ${"a".repeat(64)}, got ${"b".repeat(64)})`;
  const { deps } = makeDeps({
    ensureBinary: async () => ({ ok: false, reason, placeArchiveAt: downloads, assetName: "mediamtx_v1.21.1_linux_arm64.tar.gz" }),
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => said.text("warn").some((l) => l.includes("hand-placed archive")));
  const line = said.text("warn").find((l) => l.includes("hand-placed archive"))!;
  assert.ok(line.includes(`got ${"b".repeat(64)})`), `the line was cut short: ${line}`);
  assert.ok(line.endsWith(`in ${downloads})`), `the hand-place folder was cut short: ${line}`);
});

test("a leftover relay is stopped before the port check, so its ports read free", async () => {
  let leftoverRunning = true;
  const { deps, supervisors } = makeDeps({
    busyPorts: async () => (leftoverRunning ? [{ port: 1935, proto: "tcp" as const, holder: { kind: "process" as const, program: "mediamtx", pid: 4242 } }] : []),
    stopLeftover: async () => {
      leftoverRunning = false;
      return { kind: "stopped", pid: 4242 };
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0 && supervisors[0]!.startCalls.length > 0);
  assert.equal((await videoService.state()).relay.state, "running");
});

test("a leftover that will not stop is the failing reason: its ports are still held", async (t: TestContext) => {
  const said = recordConsole(t);
  const { deps, supervisors } = makeDeps({
    stopLeftover: async () => ({ kind: "would-not-stop", pid: 4242, error: "EPERM: operation not permitted" }),
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => videoService.current().relay.state === "failing");
  const relay = (await videoService.state()).relay as { reason: string; kind: string; retryAt: number | null };
  assert.equal(relay.kind, "port-conflict");
  assert.equal(relay.reason, "A relay left over from the last run would not stop, and may still hold the relay's ports.");
  assert.notEqual(relay.retryAt, null);
  assert.equal(supervisors.length, 0, "no relay may be spawned onto ports a leftover still holds");
  assert.ok(said.text("warn").some((l) => l.includes("(pid 4242) would not stop: EPERM")), JSON.stringify(said.text("warn")));
});

// ── A throw anywhere in the pre-supervisor steps must
//    never wedge starting=true forever ─────────────────────────────────────

test("a throwing ensureBinary (not an ok:false return) does not wedge the lifecycle — the next attempt still starts it", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const { deps, supervisors } = makeDeps({
    ensureBinary: async () => {
      calls++;
      if (calls === 1) throw new Error("EACCES: permission denied, mkdir '/data/video-relay/downloads'");
      return { ok: true, path: "/fake/mediamtx" };
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => calls === 1);
  assert.equal(supervisors.length, 0);
  const relay = (await videoService.state()).relay;
  assert.equal(relay.state, "failing", "a thrown error must still report failing, not silently do nothing");
  assert.match((relay as { reason: string }).reason, /could not start the relay: EACCES/);

  t.mock.timers.tick(restartDelayMs(0));
  await waitUntil(() => supervisors.length > 0);
  assert.equal((await videoService.state()).relay.state, "running", "the lifecycle must retry, not stay wedged");
});

test("a throw from busyPorts (not from ensureBinary) is caught the same way, by the one outer try/catch", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const { deps, supervisors } = makeDeps({
    busyPorts: async () => {
      calls++;
      if (calls === 1) throw new Error("EPERM: operation not permitted");
      return [];
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => calls === 1);
  assert.equal((await videoService.state()).relay.state, "failing");
  t.mock.timers.tick(restartDelayMs(0));
  await waitUntil(() => supervisors.length > 0);
});

// ── A pre-supervisor failure must clear when the
//    desire to run goes away, not linger with its retry timer still running ──

test("a busy port, then switched off — the failing status clears and the retry stops", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const said = recordConsole(t);
  const seen: { state: string; message: string | null }[] = [];
  const { deps } = makeDeps({ busyPorts: async () => [{ port: 1935, proto: "tcp", holder: OBS_STUDIO }] });
  const lifecycle = activate(new RelayLifecycle(deps));
  lifecycle.setConnectionListener((state, message) => seen.push({ state, message }));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  // waitUntil() against current()'s synchronous snapshot, not a bare
  // settle(): under a full-suite run's real CPU contention, a single
  // macrotask tick is not always enough for this chain (ensureBinary ->
  // busyPorts -> failPreSupervisor -> publish) to have actually settled by
  // the time the assertion runs — confirmed by this exact test flaking
  // once in a full-suite run and passing every time alone.
  await waitUntil(() => videoService.current().relay.state === "failing");
  assert.equal((await videoService.state()).relay.state, "failing");

  lifecycle.setEnabled(false);
  await waitUntil(() => videoService.current().relay.state === "off");
  assert.equal((await videoService.state()).relay.state, "off", "the failing status must clear once switched off");
  assert.equal(seen.at(-1)?.state, "disconnected");

  // The retry timer must be gone too. A retry that fires anyway finds video
  // switched off and only stops again, which changes no connection state;
  // what it does leave is a second stop line. Idle first: the "off" publish
  // can land before the first stop line does.
  await idle(lifecycle);
  const before = seen.length;
  const stops = () => said.text("log").filter((l) => l.includes("relay stopped")).length;
  const stopsBefore = stops();
  t.mock.timers.tick(restartDelayMs(0) + 1000);
  await idle(lifecycle);
  assert.equal(seen.length, before, "a cancelled retry timer fired anyway");
  assert.equal(stops(), stopsBefore, "a cancelled retry timer fired anyway, and stopped the relay a second time");
});

test("a busy port, then the last relay feed removed — same clearing", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { deps } = makeDeps({ busyPorts: async () => [{ port: 1935, proto: "tcp", holder: OBS_STUDIO }] });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await idle(lifecycle);
  // current(), the published snapshot every page is sent, not a fresh
  // state(): the clearing has to reach the wire, not only the service.
  assert.equal(videoService.current().relay.state, "failing");

  await setRelayFeeds(0);
  lifecycle.feedsChanged();
  await idle(lifecycle);
  assert.equal(videoService.current().relay.state, "off");
});

// ── 5. Logging: once per outage, never once per retry ──────────────────────

test("a repeated busy-port failure logs once, not once per retry", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const said = recordConsole(t);
  const { deps } = makeDeps({ busyPorts: async () => [{ port: 1935, proto: "tcp", holder: OBS_STUDIO }] });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await idle(lifecycle);
  t.mock.timers.tick(restartDelayMs(0));
  await idle(lifecycle);
  t.mock.timers.tick(restartDelayMs(1));
  await idle(lifecycle);
  const busyLines = said.text("warn").filter((l) => l.includes("Port 1935 is in use by OBS Studio"));
  assert.equal(busyLines.length, 1, `expected exactly one busy-port line across three failures, got: ${JSON.stringify(busyLines)}`);
});

test("a busy port's status names the program only; its pid goes to the server log only", async (t: TestContext) => {
  const said = recordConsole(t);
  const { deps } = makeDeps({ busyPorts: async () => [{ port: 1935, proto: "tcp", holder: OBS_STUDIO }] });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => videoService.current().relay.state === "failing");

  const state = await videoService.state();
  assert.equal((state.relay as { reason: string }).reason, "Port 1935 is in use by OBS Studio.");
  // "pid", not the number: a retry timestamp can carry any digits.
  assert.equal(JSON.stringify(state).includes("pid"), false, "a host pid reached the state every LAN client reads");
  assert.ok(said.text("warn").some((l) => l.includes("Port 1935 is in use by OBS Studio (pid 812).")), JSON.stringify(said.text("warn")));
});

test("downloading MediaMTX logs once per download STREAK, not once per retry", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const said = recordConsole(t);
  let ensureBinaryCalls = 0;
  const { deps } = makeDeps({
    ensureBinary: async (opts) => {
      ensureBinaryCalls++;
      opts?.onDownloadStart?.();
      return { ok: false, reason: "download failed: network error", placeArchiveAt: "/x/mediamtx.tar.gz", assetName: "mediamtx.tar.gz" };
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await idle(lifecycle);
  t.mock.timers.tick(restartDelayMs(0));
  await idle(lifecycle);
  t.mock.timers.tick(restartDelayMs(1));
  await idle(lifecycle);
  assert.equal(ensureBinaryCalls, 3, "the retry loop itself must still run three times");
  const downloadLines = said.text("log").filter((l) => l.includes("downloading MediaMTX"));
  assert.equal(downloadLines.length, 1, `expected one "downloading" line across three attempts, got: ${JSON.stringify(downloadLines)}`);
});

test("recovering from a pre-supervisor outage logs once, at the attempt that passes", async (t: TestContext) => {
  // The pre-launch checks succeed once per start, not on a timer, so there
  // is no stream of successes to wait on for one to hold: the attempt that
  // passes ends the run, as it does for the relay's reconcile.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const said = recordConsole(t);
  let attempts = 0;
  const { deps, supervisors } = makeDeps({
    busyPorts: async () => {
      attempts++;
      return attempts === 1 ? [{ port: 1935, proto: "tcp" as const, holder: OBS_STUDIO }] : [];
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await idle(lifecycle);
  assert.equal(supervisors.length, 0, "the first attempt must have failed on the busy port");

  t.mock.timers.tick(restartDelayMs(0));
  await waitUntil(() => supervisors.length > 0);
  assert.ok(
    said.text("log").some((l) => l.includes("pre-launch checks are passing again")),
    `expected a recovery line, got: ${JSON.stringify(said.text("log"))}`,
  );
});

// ── 3. A ports change restarts an already-running relay on the new ports,
//    and logs its own reason ────────────────────────────────────────────────

test("a ports change restarts a running relay, logging its own reason (not the generic stop line)", async (t) => {
  const said = recordConsole(t);
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);

  const r = await videoService.setPorts({ rtmp: 21935, srt: 28890, webrtcUdp: 28189, webrtcHttp: 28889, hls: 28888, api: 29997, rtsp: 28554 });
  assert.ok(r.ok);
  await waitUntil(() => supervisors.length > 1);

  assert.equal(supervisors[0]!.stopCalls, 1, "the ports change never stopped the old process");
  assert.equal(supervisors[1]!.startCalls.length, 1);
  assert.ok(said.text("log").some((l) => l === "[video] relay restarting on new ports"), JSON.stringify(said.text("log")));
  // Said at no level, so every level is read.
  assert.equal(said.text().some((l) => l.includes("relay stopped (")), false, "the ports-change restart must not ALSO log the generic stop line");

  const relay = (await videoService.state()).relay;
  assert.equal(relay.state, "running");
  assert.equal((relay as { ports: { rtmp: number } }).ports.rtmp, 21935, "the running relay's own ports never followed the change");
});

test("a ports change while the relay is off does not start it", async () => {
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(0);

  const r = await videoService.setPorts({ rtmp: 21935, srt: 28890, webrtcUdp: 28189, webrtcHttp: 28889, hls: 28888, api: 29997, rtsp: 28554 });
  assert.ok(r.ok);
  await idle(lifecycle);
  assert.equal(supervisors.length, 0);
});

// ── A ports change that fixes a busy port retries AT ONCE,
//    not on whatever backoff was already scheduled ─────────────────────────

test("a busy port, then a ports change that fixes it — retries immediately, not on the pending backoff", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { deps, supervisors } = makeDeps({
    busyPorts: async (ports) => (ports.rtmp === DEFAULT_VIDEO_PORTS.rtmp ? [{ port: 1935, proto: "tcp" as const, holder: OBS_STUDIO }] : []),
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await idle(lifecycle);
  assert.equal((await videoService.state()).relay.state, "failing");
  assert.equal(supervisors.length, 0);

  const r = await videoService.setPorts({ ...DEFAULT_VIDEO_PORTS, rtmp: 21935 });
  assert.ok(r.ok);
  // NO tick() here — proving this does not need the pending 1 s backoff
  // (or any later one) to elapse at all.
  await waitUntil(() => supervisors.length > 0);
  assert.equal((await videoService.state()).relay.state, "running");
});

// `this.chain.then(fn, onRejected)` catches a
// rejection of the PREVIOUS link, never of `fn` itself — so when a queued
// call's own fn rejects, the rejection propagates unhandled and poisons the
// very NEXT enqueue() call: that one's onRejected fires (catching what it
// takes to be "the previous step" failing) and its OWN fn is skipped
// entirely, silently dropping one real, queued call for every one that
// failed.
// A step on the lifecycle's own chain can reject outside every try/catch
// the start sequence has — reading the feed store to decide whether the
// relay is wanted at all. The chain must survive it (the next queued call
// still runs), and the relay must say it is failing and try again, never
// sit silent, or keep showing a "Next try at" that has already passed.
test("a step that rejects on the chain reports failing and is tried again — the next call is never dropped", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  const { deps, supervisors } = makeDeps({
    loadFeedsFile: async () => {
      reads++;
      if (reads === 1) throw new Error("EIO: i/o error, read");
      return loadRealFeedsFile();
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => videoService.current().relay.state === "failing");
  const failing = (await videoService.state()).relay as { reason: string; retryAt: number | null };
  assert.match(failing.reason, /EIO: i\/o error, read/);
  assert.notEqual(failing.retryAt, null, "a rejected step must be tried again");

  t.mock.timers.tick(restartDelayMs(0));
  await waitUntil(() => supervisors.length > 0);
  assert.equal((await videoService.state()).relay.state, "running");
});

// A step or a stop that fails while the relay is up opens its own outage run.
// Each says so once, stays quiet on the same failure again, and says it is
// working again on its next success, so a later failure is news once more.
test("a step that rejects while the relay is up logs once, stays quiet on a repeat, and logs its recovery", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const said = recordConsole(t);
  let failReads = false;
  const { deps, supervisors } = makeDeps({
    loadFeedsFile: async () => {
      if (failReads) throw new Error("EIO: i/o error, read");
      return loadRealFeedsFile();
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);
  await waitUntil(() => videoService.current().relay.state === "running");
  const stepLines = () => said.text("warn", "log").filter((l) => l.includes("EIO") || l.includes("steps are working again"));

  failReads = true;
  lifecycle.feedsChanged();
  await waitUntil(() => stepLines().length === 1);
  lifecycle.feedsChanged(); // the same failure, inside the same run
  await idle(lifecycle);
  assert.deepEqual(stepLines(), ["[video] could not start the relay: EIO: i/o error, read"]);

  failReads = false;
  t.mock.timers.tick(restartDelayMs(1)); // the retry, now able to read
  await waitUntil(() => stepLines().length === 2);
  assert.equal(stepLines()[1], "[video] the relay's start and stop steps are working again after 2 failed attempts (under a minute)");

  failReads = true;
  lifecycle.feedsChanged();
  await waitUntil(() => stepLines().length === 3);
  assert.equal(stepLines()[2], "[video] could not start the relay: EIO: i/o error, read", "a failure after the recovery is a new run");
  assert.equal(supervisors.length, 1, "the relay stayed up throughout");
});

test("a stop that rejects logs once, stays quiet on a repeat, and logs its recovery at the next stop that works", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); // the failed stop's own retry stays out of it
  const said = recordConsole(t);
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length === 1);
  const stopLines = () => said.text("warn", "log").filter((l) => l.includes("stop blew up") || l.includes("stopping the relay is working again"));

  // A ports change stops the running relay and starts another, keeping the
  // relay wanted throughout, so nothing forgets the run in between. A stop that
  // fails starts nothing on top of the relay it could not stop.
  supervisors[0]!.stopRejectsOnce = true;
  lifecycle.portsChanged();
  await waitUntil(() => supervisors[0]!.stopCalls === 1);
  await idle(lifecycle);
  assert.equal(supervisors.length, 1, "a relay started on top of one that would not stop");
  supervisors[0]!.stopRejectsOnce = true;
  lifecycle.portsChanged();
  await waitUntil(() => supervisors[0]!.stopCalls === 2);
  await idle(lifecycle);
  assert.equal(supervisors.length, 1);
  assert.deepEqual(stopLines(), ["[video] could not stop the relay: stop blew up"]);

  lifecycle.portsChanged();
  await waitUntil(() => supervisors.length === 2);
  assert.deepEqual(stopLines(), [
    "[video] could not stop the relay: stop blew up",
    "[video] stopping the relay is working again after 2 failed attempts (under a minute)",
  ]);
});

test("a retry whose own step rejects shows the new failure and a new next try, never the passed one", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let busyCalls = 0;
  let failNextRead = false;
  const { deps, supervisors } = makeDeps({
    busyPorts: async () => (++busyCalls === 1 ? [{ port: 1935, proto: "tcp" as const, holder: OBS_STUDIO }] : []),
    loadFeedsFile: async () => {
      if (failNextRead) {
        failNextRead = false;
        throw new Error("EIO: i/o error, read");
      }
      return loadRealFeedsFile();
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => videoService.current().relay.state === "failing");
  const first = (await videoService.state()).relay as { reason: string; retryAt: number };
  assert.match(first.reason, /Port 1935/);

  failNextRead = true; // the retry's own "is the relay wanted" read
  t.mock.timers.tick(restartDelayMs(0));
  await waitUntil(() => /EIO/.test((videoService.current().relay as { reason?: string }).reason ?? ""));
  const second = (await videoService.state()).relay as { reason: string; retryAt: number };
  assert.ok(second.retryAt > first.retryAt, `the next try must move on from the one that passed (${first.retryAt} -> ${second.retryAt})`);

  t.mock.timers.tick(restartDelayMs(1));
  await waitUntil(() => supervisors.length > 0);
});

// A rejected supervisor.stop() used to be logged and forgotten: the lifecycle
// dropped the supervisor and detached the service, so a half-stopped child was
// nobody's to stop again, and the relay read "off" while it may still run.
test("a rejected stop() keeps the supervisor, reads failing, and stops it again on the backoff", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const said = recordConsole(t);
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);
  assert.equal((await videoService.state()).relay.state, "running");

  supervisors[0]!.stopRejectsOnce = true;
  lifecycle.setEnabled(false);
  await waitUntil(() => supervisors[0]!.stopCalls === 1);
  await idle(lifecycle);
  const relay = (await videoService.state()).relay;
  assert.equal(relay.state, "failing", "a relay that would not stop read as off");
  assert.match((relay as { reason: string }).reason, /could not stop the relay: stop blew up/);

  t.mock.timers.tick(restartDelayMs(0));
  await waitUntil(() => supervisors[0]!.stopCalls === 2);
  await idle(lifecycle);
  assert.equal((await videoService.state()).relay.state, "off");
  assert.equal(supervisors.length, 1);
  const stopFailureLines = said.text("warn").filter((w) => w.startsWith("[video] could not stop the relay"));
  assert.equal(stopFailureLines.length, 1, `expected exactly one stop-failure line, got: ${JSON.stringify(said.text("warn"))}`);
});

test("switched back on while a stop has failed, the old relay is stopped before a new one starts", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  recordConsole(t);
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length === 1);

  supervisors[0]!.stopRejectsOnce = true;
  lifecycle.setEnabled(false);
  await waitUntil(() => supervisors[0]!.stopCalls === 1);
  lifecycle.setEnabled(true);
  await idle(lifecycle);
  assert.equal(supervisors[0]!.stopCalls, 2, "the relay that would not stop was never stopped again");
  assert.equal(supervisors.length, 2);
  assert.equal((await videoService.state()).relay.state, "running");
});

// this.supervisor used to be assigned before
// makeRelay()/attachRelay() ran, so a throw from either left this.supervisor
// pointing at a supervisor with a real, running, UNATTACHED child — isUp()
// true forever, and every later setEnabled()/feedsChanged() believed the
// relay was already up and never tried again.
test("a throw from attachRelay stops the orphaned supervisor and lets the NEXT attempt actually retry", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let throwOnce = true;
  const { deps, supervisors } = makeDeps({
    makeRelay: () => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("makeRelay blew up");
      }
      return fakeRelay();
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  // Real wall-clock polling, not settle() — the catch this test is
  // exercising is several awaits deep inside startRelay() (ensureBinary,
  // busyPorts, the config write, supervisor.start(), THEN this one), and
  // itself awaits supervisor.stop() — see waitUntil()'s own comment.
  await waitUntil(() => supervisors.length > 0 && supervisors[0]!.stopCalls > 0);

  // The first supervisor DID start (a real child would be running) but was
  // never attached — it must have been stopped, not left running unattached.
  assert.equal(supervisors.length, 1);
  assert.equal(supervisors[0]!.stopCalls, 1, "the orphaned supervisor was never stopped");
  assert.equal((await videoService.state()).relay.state, "failing");

  // The scheduled retry must actually retry — not see isUp() still true
  // from the orphaned supervisor and give up forever.
  t.mock.timers.tick(restartDelayMs(0));
  await waitUntil(() => supervisors.length > 1);
  assert.equal((await videoService.state()).relay.state, "running");
});

// The orphaned supervisor's own stop() —
// called from the same catch as the test above — used to be
// `.catch(() => {})`, swallowing a failure there completely. A supervisor
// that will not stop (killLeftover()'s own EPERM, say) is a second real
// fact an operator needs, not silence.
test("a stop() failure on the orphaned supervisor logs once and is folded into the failing reason, not swallowed", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const said = recordConsole(t);
  const supervisors: FakeSupervisor[] = [];
  const { deps } = makeDeps({
    makeSupervisor: () => {
      const s = new FakeSupervisor();
      s.stopRejectsOnce = true; // the orphan-cleanup stop() will reject
      supervisors.push(s);
      return s;
    },
    makeRelay: () => {
      throw new Error("makeRelay blew up");
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => (videoService.current().relay as { reason?: string }).reason?.includes("could not stop") === true);

  const relay = (await videoService.state()).relay;
  assert.equal(relay.state, "failing");
  if (relay.state === "failing") {
    assert.match(relay.reason, /could not start the relay: makeRelay blew up/);
    assert.match(relay.reason, /could not stop the orphaned relay process: stop blew up/);
  }
  // One line says it: the failing reason, which already carries the stop
  // failure after the attach failure that caused it.
  const stopFailureLines = said.text("warn").filter((w) => w.includes("could not stop the orphaned relay process"));
  assert.deepEqual(
    stopFailureLines,
    ["[video] could not start the relay: makeRelay blew up; could not stop the orphaned relay process: stop blew up"],
    "the stop failure must be logged once, in the failing reason",
  );
  // The supervisor that would not stop is still ours: the retry stops it again.
  t.mock.timers.tick(restartDelayMs(0));
  await idle(lifecycle);
  assert.equal(supervisors[0]!.stopCalls, 2, "the orphan that would not stop was never stopped again");
});

// this.attempt used to reset to 0
// the moment supervisor.start() itself succeeded, BEFORE the attach try —
// so a makeRelay/attachRelay that keeps throwing always computed its
// backoff from attempt 0 (a flat 1 s floor forever), never accumulating
// like every other repeated pre-supervisor failure: 31 supervisors created
// (and orphaned) in 30 s of mocked time.
test("a makeRelay that keeps throwing backs off between retries, not a flat 1 s floor forever", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { deps, supervisors } = makeDeps({
    makeRelay: () => {
      throw new Error("makeRelay blew up");
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);

  // Stepped one attempt at a time, waiting on each attempt's own evidence (a
  // new supervisor, and a fresh failing status naming when it retries) in
  // real time. An earlier version ticked 1 s at a time with a fixed number of
  // settle() rounds after each, and failed on a loaded CI runner (3 attempts
  // by 30 s where 4 were due) because the retry chain had not finished in
  // that many turns. Nothing here depends on how fast the chain runs.
  let lastRetryAt: number | null = null;
  const relay = () => videoService.current().relay as { state: string; retryAt?: number | null };
  const failedAgain = (n: number) => () =>
    supervisors.length === n && relay().state === "failing" && typeof relay().retryAt === "number" && relay().retryAt !== lastRetryAt;

  for (let k = 0; k < 5; k++) {
    await waitUntil(failedAgain(k + 1));
    lastRetryAt = relay().retryAt ?? null;
    if (k === 4) break;
    // The backoff after attempt k+1 is restartDelayMs(k): 1, 2, 4, 8 s. Short
    // of it by 1 ms, nothing may start. A flat 1 s floor starts the next
    // attempt here from the second wait on, which is the bug this guards.
    const delay = restartDelayMs(k);
    t.mock.timers.tick(delay - 1);
    const early = await waitUntil(() => supervisors.length > k + 1, 300).then(() => true, () => false);
    assert.equal(early, false, `attempt ${k + 2} started before its ${delay} ms backoff — the retry never backed off`);
    t.mock.timers.tick(1);
  }

  // Every supervisor created was also stopped — none left orphaned.
  await waitUntil(() => supervisors.every((s) => s.stopCalls === 1));
  assert.equal(supervisors.length, 5);
});

// prelaunchOutage was never reset
// when the relay was no longer wanted, so a SECOND busy-port outage after
// switching off and back on read as a continuation of the FIRST (still
// inside its own `spokenAt` window) and stayed silent.
test("a busy-port outage, switch off, switch back on into the SAME busy port — the second outage logs too", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const said = recordConsole(t);
  const { deps } = makeDeps({ busyPorts: async () => [{ port: 1935, proto: "tcp", holder: OBS_STUDIO }] });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  // waitUntil(), not a bare settle() — see the switched-off test's comment:
  // this exact assertion flaked in a full-suite run and passed every time
  // run alone.
  await waitUntil(() => videoService.current().relay.state === "failing");

  lifecycle.setEnabled(false);
  await waitUntil(() => videoService.current().relay.state === "off");
  lifecycle.setEnabled(true);
  await waitUntil(() => videoService.current().relay.state === "failing");

  const busyLines = said.text("warn").filter((l) => l.includes("Port 1935 is in use by OBS Studio"));
  assert.equal(busyLines.length, 2, `expected the SECOND switch-on's outage to log its own first failure too, got: ${JSON.stringify(busyLines)}`);
});

// ── 10. The readiness poll: backs off between retries, stops on a
//    successful reconcile alone ─────────────────────────────────────────────

test("the readiness poll backs off with restartDelayMs between retries while the relay does not answer", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reconcileCalls = 0;
  const { deps, supervisors } = makeDeps({
    makeRelay: () =>
      fakeRelay({ reconcile: async () => {
        reconcileCalls++;
        if (reconcileCalls < 4) throw new Error("relay unreachable");
      } }),
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);
  await waitUntil(() => reconcileCalls === 1); // the immediate first attempt

  t.mock.timers.tick(restartDelayMs(1));
  await waitUntil(() => reconcileCalls === 2);
  t.mock.timers.tick(restartDelayMs(2) - 1);
  await idle(lifecycle);
  assert.equal(reconcileCalls, 2, "the THIRD attempt must wait restartDelayMs(2), not fire on the same delay as the first retry");
  t.mock.timers.tick(1);
  await waitUntil(() => reconcileCalls === 3);
});

// Stop landing while a readiness tick is still waiting on its reconcile: the
// tick must not re-arm once it comes back, and the NEXT start must run its
// own poll rather than find the stale timer and assume one is going.
test("a stop during an in-flight readiness tick cancels it, and the next start runs its own poll", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: string[] = [];
  let releaseFirst!: () => void;
  const { deps, supervisors } = makeDeps({
    makeRelay: () => {
      const relayNo = supervisors.length;
      return fakeRelay({ reconcile: async () => {
        calls.push(`reconcile relay ${relayNo}`);
        if (relayNo === 1 && calls.length === 1) {
          await new Promise<void>((resolve) => (releaseFirst = resolve));
          throw new Error("relay unreachable");
        }
      } });
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => calls.length === 1); // the first tick, now in flight

  lifecycle.setEnabled(false);
  await waitUntil(() => videoService.current().relay.state === "off");
  releaseFirst(); // the in-flight reconcile comes back failed, after the stop
  await idle(lifecycle);

  // Switched straight back on, with no time passing: the new relay's own
  // poll must make its first attempt at once. A stale timer re-armed by the
  // stopped tick made startReadinessPoll() believe a poll was already
  // going, so the new relay waited out the old one's backoff instead.
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length === 2);
  await waitUntil(() => calls.includes("reconcile relay 2"));

  // And the stopped tick never comes back: nothing re-armed it, so once the
  // new relay has answered, no stale timer reconciles it again later.
  t.mock.timers.tick(60_000);
  await idle(lifecycle);
  assert.deepEqual(calls, ["reconcile relay 1", "reconcile relay 2"], "the stopped relay's readiness tick re-armed and ran again");
});

test("a respawned relay is reconciled again: its paths went with the process that exited", async () => {
  let reconciles = 0;
  const { deps, supervisors } = makeDeps({ makeRelay: () => fakeRelay({ reconcile: async () => void reconciles++ }) });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => reconciles === 1);
  supervisors[0]!.setStatus({ state: "failing", reason: "exit code 1", retryAt: Date.now() + 1000, neverStarted: false });
  supervisors[0]!.setStatus({ state: "running", since: Date.now() });
  await waitUntil(() => reconciles === 2);
});

// The readiness poll's first tick starts from inside the supervisor's own
// "running" event. A reconcile that succeeds on that first attempt must count
// for the new process, whichever "status" listener the supervisor calls first.
test("a respawn whose first reconcile succeeds serves its feeds, with no feed edit", async () => {
  let reconciles = 0;
  const { deps, supervisors } = makeDeps({ makeRelay: () => fakeRelay({ reconcile: async () => void reconciles++ }) });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1, "pull");
  lifecycle.setEnabled(true);
  await waitUntil(() => reconciles === 1);
  await waitUntil(() => !("refuse" in videoService.relayTarget("f0", "whep")));

  supervisors[0]!.setStatus({ state: "failing", reason: "killed by SIGKILL", retryAt: Date.now() + 1000, neverStarted: false });
  supervisors[0]!.setStatus({ state: "running", since: Date.now() });
  await waitUntil(() => reconciles === 2);
  await waitUntil(() => videoService.current().relay.state === "running");
  await idle(lifecycle);

  assert.deepEqual(videoService.relayTarget("f0", "whep"), {
    host: "127.0.0.1",
    port: DEFAULT_VIDEO_PORTS.webrtcHttp,
    owner: "f0",
    path: "/f0/whep",
  });
});

test("a normal start logs no reconcile failure: the first attempt lands before the relay's API is open", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const said = recordConsole(t);
  // The API is shut for the first attempt, to every call alike, as a real
  // relay's is for the moment after it spawns.
  let reconcileCalls = 0;
  let apiOpen = false;
  const { deps } = makeDeps({
    makeRelay: () => ({
      ...fakeRelay({ reconcile: async () => {
        reconcileCalls++;
        if (!apiOpen) throw new Error("fetch failed");
      } }),
      status: async () => {
        if (!apiOpen) throw new Error("fetch failed");
        return [];
      },
    }),
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => reconcileCalls === 1);
  apiOpen = true;
  t.mock.timers.tick(restartDelayMs(1));
  await waitUntil(() => reconcileCalls === 2);
  await idle(lifecycle);
  // Said at no level, so every level is read.
  assert.deepEqual(said.text().filter((l) => l.includes("reconcil")), [], "the relay opening its API a moment late is not news");
});

test("the readiness poll stops on a successful reconcile ALONE, even before the version is known", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { deps, order } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  // version() is left null the whole time — reconcile still applied on the
  // very first attempt (the fake relay's reconcile always succeeds), and
  // that alone must be enough to stop the poll. Waited on, not settle()d: the
  // start sequence reads the feed file and a secrets key first, and no fixed
  // number of turns covers how long that takes under load.
  await waitUntil(() => order.includes("reconcile") && videoService.current().relay.state === "running");
  const relay = (await videoService.state()).relay;
  assert.equal(relay.state, "running");

  // relay.state === "running" alone stays
  // green even if the poll were re-gated on loggedStartedThisRun instead of
  // the reconcile itself — the supervisor's OWN status is already
  // "running" regardless of whether the poll noticed and stopped. Counting
  // reconcile calls is the only thing that catches that regression: ticking
  // well past several more backoff windows must add NONE.
  const reconcileCallsAtStop = order.filter((o) => o === "reconcile").length;
  assert.equal(reconcileCallsAtStop, 1, "reconcile ran more than once before the poll had any reason to retry");
  // Several ticks, each awaited with whenIdle() — a mocked clock's tick()
  // advances time synchronously, but startReadinessPoll()'s own tick() is
  // async (awaits reconcileRelay()); a bare tick() with no wait in between
  // asserts before that continuation has actually run, which is exactly
  // how this assertion stayed green with the re-gating bug reintroduced —
  // its own reconcile call had not happened yet by the time it ran.
  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(30_000);
    await idle(lifecycle);
  }
  assert.equal(
    order.filter((o) => o === "reconcile").length,
    reconcileCallsAtStop,
    "the readiness poll kept ticking after its first success — it did not actually stop",
  );
});

// ── 6/9: relayConnectionState — the one place a RelayStatus becomes the
//    integration row ─────────────────────────────────────────────────────────

test("relayConnectionState maps every RelayStatus to the integration row, never a blank version", () => {
  assert.deepEqual(relayConnectionState({ state: "off" }), { state: "disconnected", message: null });
  assert.deepEqual(
    relayConnectionState({ state: "downloading", receivedBytes: 10, totalBytes: 100 }),
    { state: "connecting", message: "Downloading MediaMTX v1.21.1 (10%)" },
  );
  assert.deepEqual(
    relayConnectionState({ state: "starting", version: null }),
    { state: "connecting", message: "Starting the relay" },
  );
  assert.deepEqual(
    relayConnectionState({ state: "running", version: "v1.21.1", ports: DEFAULT_VIDEO_PORTS }),
    { state: "connected", message: "MediaMTX v1.21.1" },
  );
  // A supervisor mid-spawn, version not yet known — must never
  // read "connected: MediaMTX " with nothing after it.
  assert.deepEqual(
    relayConnectionState({ state: "running", version: "", ports: DEFAULT_VIDEO_PORTS }),
    { state: "connected", message: null },
  );
  assert.deepEqual(
    relayConnectionState({ state: "failing", reason: "Port 1935 is in use by OBS.", kind: "port-conflict", retryAt: null }),
    { state: "error", message: "Port 1935 is in use by OBS." },
  );
  assert.deepEqual(
    relayConnectionState({ state: "failing", reason: "The relay is not answering", kind: "not-answering", retryAt: null }),
    { state: "error", message: "The relay is not answering" },
  );
});

test("the connection listener is told every transition, ending in error for a failing relay", async () => {
  const seen: { state: string; message: string | null }[] = [];
  const { deps, supervisors } = makeDeps({
    busyPorts: async () => [{ port: 1935, proto: "tcp", holder: OBS_STUDIO }],
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  lifecycle.setConnectionListener((state, message) => seen.push({ state, message }));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => seen.some((s) => s.state === "error"));

  assert.equal(supervisors.length, 0);
  assert.ok(seen.some((s) => s.state === "connecting"), JSON.stringify(seen));
  assert.ok(
    seen.some((s) => s.state === "error" && s.message === "Port 1935 is in use by OBS Studio."),
    JSON.stringify(seen),
  );
});

// The connection row never reached "connected /
// MediaMTX <version>" when the banner arrived AFTER attach — nothing
// published when the version became known, so the row stuck on "connected"
// with a blank version until some UNRELATED change happened to publish
// again. The real sequence: attach while version() is still null, THEN
// the banner line arrives.
test("the connection row catches up to the version once the banner line arrives, with no other change forcing it", async () => {
  const seen: { state: string; message: string | null }[] = [];
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  lifecycle.setConnectionListener((state, message) => seen.push({ state, message }));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);
  assert.equal((await videoService.state()).relay.state, "running");
  assert.equal(
    seen.filter((s) => s.state === "connected" && s.message !== null).length,
    0,
    "the row already shows a version before the banner has even arrived",
  );

  // The banner: supervisor.ts's real attachReader() updates version() BEFORE
  // emitting "line" — this is that same order, on the fake.
  supervisors[0]!.ver = "v1.21.1";
  supervisors[0]!.emit("line", "INF MediaMTX v1.21.1, using config config.yml");

  await waitUntil(() => seen.some((s) => s.state === "connected" && s.message === "MediaMTX v1.21.1"));
});

// ── 9: ensureBinary's discriminator reaches the wire unchanged ─────────────

test("a download failure carries assetName and the hand-place folder to RelayStatus, relative to the data folder", async (t: TestContext) => {
  const said = recordConsole(t);
  const downloads = path.join(TMP, "video-relay", "downloads");
  const { deps, order } = makeDeps({
    ensureBinary: async () => {
      order.push("ensureBinary");
      return { ok: false, reason: "checksum mismatch", placeArchiveAt: downloads, assetName: "mediamtx.tar.gz" };
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => videoService.current().relay.state === "failing");

  const relay = (await videoService.state()).relay;
  assert.equal(relay.state, "failing");
  assert.equal((relay as { reason: string }).reason, "checksum mismatch");
  assert.equal((relay as { placeArchiveAt?: string }).placeArchiveAt, path.join("video-relay", "downloads"));
  assert.equal((relay as { assetName?: string }).assetName, "mediamtx.tar.gz");
  assert.ok(
    said.text("warn").some((l) => l.includes(`to place it by hand: mediamtx.tar.gz in ${downloads}`)),
    `the server log must keep the full path: ${JSON.stringify(said.text("warn"))}`,
  );
});

test("an unsupported platform (assetName: null) never invents a hand-place path", async () => {
  const { deps } = makeDeps({
    ensureBinary: async () => ({
      ok: false,
      reason: "Video relay is not available for win32 arm64.",
      placeArchiveAt: "/data/video-relay/downloads",
      assetName: null,
    }),
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  // waitUntil(), not a bare settle() — the
  // same chain the busy-port tests were hardened against (a single
  // macrotask tick is not always enough for ensureBinary -> ... ->
  // failPreSupervisor to have actually run under real CPU contention).
  await waitUntil(() => videoService.current().relay.state === "failing");

  const relay = (await videoService.state()).relay;
  assert.equal(relay.state, "failing");
  assert.equal((relay as { assetName?: string }).assetName, undefined);
});

// An unsupported platform never
// retries — no pinned asset exists for this platform/arch, ever, so a
// backoff timer here would retry forever against a fact that cannot
// change, and the page must show no "Next try at" either.
test("an unsupported platform never retries — no 'Next try at', and ensureBinary is never called again", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let ensureBinaryCalls = 0;
  const { deps } = makeDeps({
    ensureBinary: async () => {
      ensureBinaryCalls++;
      return {
        ok: false,
        reason: "Video relay is not available for win32 arm64.",
        placeArchiveAt: "/data/video-relay/downloads",
        assetName: null,
      };
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await idle(lifecycle);

  const relay = (await videoService.state()).relay;
  assert.equal(relay.state, "failing");
  assert.equal((relay as { retryAt: number | null }).retryAt, null, "an unsupported platform must show no retry time");
  assert.equal(ensureBinaryCalls, 1);

  // Tick well past every backoff this class ever schedules (its cap is
  // 60 s) — a real retry timer would have fired several times by now.
  t.mock.timers.tick(120_000);
  await idle(lifecycle);
  assert.equal(ensureBinaryCalls, 1, "ensureBinary was called again — a retry was scheduled for a platform that can never fix itself");
});

// ── 5 (log wording): the two stop reasons, and the started line ───────────

test("logs relay stopped, naming which of the two reasons", async (t) => {
  const said = recordConsole(t);
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);

  lifecycle.setEnabled(false);
  await waitUntil(() => said.text("log").some((l) => l.includes("relay stopped")));
  assert.ok(said.text("log").some((l) => l.includes("relay stopped (video switched off)")), JSON.stringify(said.text("log")));

  said.lines.length = 0;
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 1);
  await setRelayFeeds(0);
  lifecycle.feedsChanged();
  await waitUntil(() => said.text("log").some((l) => l.includes("relay stopped")));
  assert.ok(said.text("log").some((l) => l.includes("relay stopped (no relay feeds)")), JSON.stringify(said.text("log")));
});

test("logs the relay started line with its version and ports, once per process — a respawn is a new one", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const said = recordConsole(t);
  // The reconcile fake fails until the version is known — the same
  // ordering the real binary always gives (its startup banner, which sets
  // version(), is the very first line it ever prints, strictly before the
  // API opens). Without this, a reconcile that succeeds on
  // its very first (version-less) attempt stops the poll before it ever
  // gets a later tick to notice the version arriving, which is a fair thing
  // for a FAKE to do but not for the real relay.
  let versionKnown = false;
  const { deps, supervisors } = makeDeps({
    makeRelay: () =>
      fakeRelay({ reconcile: async () => {
        if (!versionKnown) throw new Error("relay unreachable");
      } }),
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);

  // version() is null until the relay's own startup banner is parsed —
  // the readiness poll's own tick is what notices it flip.
  supervisors[0]!.ver = "v1.21.1";
  versionKnown = true;
  t.mock.timers.tick(restartDelayMs(1));
  await waitUntil(() => said.text("log").some((l) => l.includes("relay started")));

  const started = said.text("log").filter((l) => l.includes("relay started"));
  assert.equal(started.length, 1, `expected exactly one "relay started" line, got: ${JSON.stringify(started)}`);
  assert.match(started[0]!, /relay started: MediaMTX v1\.21\.1, RTMP 1935, SRT 8890, video to screens UDP 8189/);

  // A respawn is a new process, and the log says it came up: after the
  // exit line, a "relay started" for the process now running.
  said.lines.length = 0;
  supervisors[0]!.setStatus({ state: "failing", reason: "exited with code 1", retryAt: Date.now() + 1000, neverStarted: false });
  supervisors[0]!.setStatus({ state: "running", since: Date.now() });
  await waitUntil(() => said.text("log").some((l) => l.includes("relay started")));
  await idle(lifecycle);
  assert.equal(said.text("log").filter((l) => l.includes("relay started")).length, 1, "expected the respawned process announced once");
});

test("a respawned process that exits before its API ever answers is not announced as started", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const said = recordConsole(t);
  let apiOpen = true;
  const { deps, supervisors } = makeDeps({
    makeRelay: () =>
      fakeRelay({ reconcile: async () => {
        if (!apiOpen) throw new Error("fetch failed");
      } }),
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => said.text("log").some((l) => l.includes("relay started")));
  said.lines.length = 0;

  apiOpen = false; // the respawned process dies before it opens its API
  supervisors[0]!.ver = "v1.21.1";
  supervisors[0]!.setStatus({ state: "failing", reason: "exited with code 1", retryAt: Date.now() + 1000, neverStarted: false });
  supervisors[0]!.setStatus({ state: "running", since: Date.now() });
  await idle(lifecycle);
  supervisors[0]!.setStatus({ state: "failing", reason: "exited with code 1", retryAt: Date.now() + 2000, neverStarted: false });
  await idle(lifecycle);
  // Said at no level, so every level is read.
  assert.deepEqual(said.text().filter((l) => l.includes("relay started")), [], "a process that never answered was announced as started");
});

test("the two 'starting' messages are one wording — the connection row and the status line agree", async () => {
  const { deps } = makeDeps({ ensureBinary: () => new Promise(() => {}) });
  const lifecycle = activate(new RelayLifecycle(deps));
  const seen: { state: string; message: string | null }[] = [];
  lifecycle.setConnectionListener((state, message) => seen.push({ state, message }));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => seen.some((s) => s.state === "connecting"));
  assert.equal(seen.find((s) => s.state === "connecting")?.message, "Starting the relay");
});

// ── Audio conversion: the relay listens for RTSP exactly while ffmpeg is usable ──

async function configOf(supervisor: { startCalls: { configPath: string }[] }): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(supervisor.startCalls[0]!.configPath, "utf8")) as Record<string, unknown>;
}

test("with a usable ffmpeg the relay is started listening for RTSP on loopback, and its port is checked", async () => {
  const asked: boolean[] = [];
  const { deps, supervisors } = makeDeps({
    listenCapable: async () => true,
    busyPorts: async (_ports, rtsp) => {
      asked.push(rtsp);
      return [];
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);
  assert.deepEqual(asked, [true]);
  const config = await configOf(supervisors[0]!);
  assert.equal(config.rtsp, true);
  assert.equal(config.rtspAddress, `127.0.0.1:${DEFAULT_VIDEO_PORTS.rtsp}`);
  assert.deepEqual(config.rtspTransports, ["tcp"]);
});

test("without one the relay does not listen for RTSP and its port is not checked", async () => {
  const asked: boolean[] = [];
  const { deps, supervisors } = makeDeps({
    busyPorts: async (_ports, rtsp) => {
      asked.push(rtsp);
      return [];
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);
  assert.deepEqual(asked, [false]);
  const config = await configOf(supervisors[0]!);
  assert.equal(config.rtsp, false);
  assert.equal("rtspAddress" in config, false);
});

test("ffmpeg becoming usable restarts a running relay once, to turn RTSP on; asking again changes nothing", async (t) => {
  const said = recordConsole(t);
  let capable = false;
  const { deps, supervisors } = makeDeps({ listenCapable: async () => capable });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);

  lifecycle.listenCapabilityChanged();
  await idle(lifecycle);
  assert.equal(supervisors.length, 1, "restarted though nothing changed");

  capable = true;
  lifecycle.listenCapabilityChanged();
  await waitUntil(() => supervisors.length > 1);
  assert.equal(supervisors[0]!.stopCalls, 1);
  assert.equal((await configOf(supervisors[1]!)).rtsp, true);
  assert.ok(said.text("log").includes("[video] relay restarting to turn on audio conversion (ffmpeg is usable now)"), JSON.stringify(said.text("log")));

  lifecycle.listenCapabilityChanged();
  await idle(lifecycle);
  assert.equal(supervisors.length, 2, "restarted again though the answer is the same");

  capable = false;
  lifecycle.listenCapabilityChanged();
  await waitUntil(() => supervisors.length > 2);
  assert.equal((await configOf(supervisors[2]!)).rtsp, false);
});

test("ffmpeg changing while the relay is off starts nothing", async () => {
  const { deps, supervisors } = makeDeps({ listenCapable: async () => true });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(0);
  lifecycle.listenCapabilityChanged();
  await idle(lifecycle);
  assert.equal(supervisors.length, 0);
});

test("a busy RTSP port starts the relay without RTSP, says so once, and never stops the video", async (t) => {
  const said = recordConsole(t);
  const { deps, supervisors } = makeDeps({
    listenCapable: async () => true,
    busyPorts: async (ports, rtsp) => (rtsp ? [{ port: ports.rtsp, proto: "tcp" as const, holder: OBS_STUDIO }] : []),
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);
  assert.equal((await videoService.state()).relay.state, "running", "the video relay did not start for a busy audio port");
  const config = await configOf(supervisors[0]!);
  assert.equal(config.rtsp, false);
  assert.equal("rtspAddress" in config, false);
  await videoService.setPorts({ ...DEFAULT_VIDEO_PORTS, rtmp: 21935 }); // restarts: the same block, said again?
  await waitUntil(() => supervisors.length > 1);
  assert.equal(said.text("warn").filter((l) => l.includes("audio conversion is off")).length, 1, JSON.stringify(said.text("warn")));
  assert.match(said.text("warn")[0] ?? "", /the RTSP port 8554 is in use by/);
});

test("another port busy beside RTSP still fails the start as before", async () => {
  const { deps, supervisors } = makeDeps({
    listenCapable: async () => true,
    busyPorts: async (ports) => [
      { port: ports.rtsp, proto: "tcp" as const, holder: OBS_STUDIO },
      { port: ports.rtmp, proto: "tcp" as const, holder: OBS_STUDIO },
    ],
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await idle(lifecycle);
  assert.equal(supervisors.length, 0);
  assert.equal((await videoService.state()).relay.state, "failing");
});

test("saving ffmpeg's path while the RTSP port is busy does not restart a relay that is running fine", async (t) => {
  const said = recordConsole(t);
  const { deps, supervisors } = makeDeps({
    listenCapable: async () => true,
    busyPorts: async (ports, rtsp) => (rtsp ? [{ port: ports.rtsp, proto: "tcp" as const, holder: OBS_STUDIO }] : []),
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length > 0);
  lifecycle.listenCapabilityChanged();
  await idle(lifecycle);
  assert.equal(supervisors.length, 1, "the live relay was restarted for nothing");
  assert.equal(supervisors[0]!.stopCalls, 0);
  // Said at no level, so every level is read.
  assert.equal(said.text().some((l) => l.includes("restarting to turn")), false, JSON.stringify(said.text("log")));
});

// The real leftover check runs before every start attempt. Built fresh each
// time, it forgot it had already said relay.pid could not be read, and said it
// again on every retry.
test("the real leftover check says a relay.pid it cannot read once, not once per attempt", async (t: TestContext) => {
  const pidfile = path.join(relayDir(), "relay.pid");
  await fs.mkdir(pidfile, { recursive: true }); // a directory: EISDIR on read
  const said = recordConsole(t);
  try {
    await REAL_DEPS.stopLeftover("mediamtx");
    await REAL_DEPS.stopLeftover("mediamtx");
  } finally {
    await fs.rm(pidfile, { recursive: true, force: true });
  }
  assert.equal(said.text("warn").filter((l) => l.startsWith("[video] could not read relay.pid:")).length, 1, JSON.stringify(said.text("warn")));
});

// relay-lifecycle runs the leftover check itself just before every start, so
// the supervisor it starts must not run it again and say the same thing twice.
test("on a host whose ps cannot run, a start says it could not check for a leftover once", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await fs.mkdir(relayDir(), { recursive: true });
  const pidfile = path.join(relayDir(), "relay.pid");
  await fs.writeFile(pidfile, "4242", "utf8");
  const said = recordConsole(t);
  const pathWas = process.env.PATH;
  process.env.PATH = ""; // no ps, and no relay binary either: the spawn fails, which is fine here
  const supervisor = REAL_DEPS.makeSupervisor();
  try {
    await REAL_DEPS.stopLeftover("mediamtx");
    await supervisor.start("mediamtx", path.join(relayDir(), "mediamtx.yml"));
  } finally {
    process.env.PATH = pathWas;
    await supervisor.stop();
    await fs.rm(pidfile, { force: true });
  }
  const lines = said.text("warn").filter((l) => l.includes("could not tell whether a relay left over"));
  assert.equal(lines.length, 1, JSON.stringify(said.text("warn")));
});

// A stop that has to be retried before each start must not reset the start's
// backoff: with makeRelay always throwing and every orphan's first stop()
// rejecting, the retries once ran on a flat 1 s floor.
async function supervisorsIn30s(t: TestContext, stopFailsOnce: boolean): Promise<number> {
  const supervisors: FakeSupervisor[] = [];
  const { deps } = makeDeps({
    makeSupervisor: () => {
      const s = new FakeSupervisor();
      s.stopRejectsOnce = stopFailsOnce;
      supervisors.push(s);
      return s;
    },
    makeRelay: () => {
      throw new Error("makeRelay blew up");
    },
  });
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await idle(lifecycle);
  for (let s = 0; s < 30; s++) {
    t.mock.timers.tick(1000);
    await idle(lifecycle);
  }
  lifecycle.setEnabled(false);
  await idle(lifecycle);
  return supervisors.length;
}

test("an attach that keeps failing backs off the same whether or not each orphan's stop has to be retried", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  recordConsole(t);
  const control = await supervisorsIn30s(t, false);
  const probe = await supervisorsIn30s(t, true);
  assert.ok(probe <= control, `${probe} supervisors in 30 s with a retried stop, against ${control} without`);
});

test("once a failed stop is retried and lands, a healthy relay is left alone", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  recordConsole(t);
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length === 1);
  supervisors[0]!.stopRejectsOnce = true;
  lifecycle.setEnabled(false);
  await idle(lifecycle);
  t.mock.timers.tick(restartDelayMs(0));
  await idle(lifecycle);
  assert.equal(supervisors[0]!.stopCalls, 2);

  lifecycle.setEnabled(true);
  await idle(lifecycle);
  assert.equal(supervisors.length, 2);
  lifecycle.feedsChanged();
  await idle(lifecycle);
  assert.equal(supervisors[1]!.stopCalls, 0, "a healthy relay was restarted by a reconcile");
  assert.equal(supervisors.length, 2);
});

test("a stop that keeps failing is retried on a growing backoff", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  recordConsole(t);
  const { deps, supervisors } = makeDeps();
  const lifecycle = activate(new RelayLifecycle(deps));
  await setRelayFeeds(1);
  lifecycle.setEnabled(true);
  await waitUntil(() => supervisors.length === 1);
  const retryIn = () => ((videoService.current().relay as { retryAt?: number }).retryAt ?? NaN) - Date.now();
  const waits: number[] = [];
  supervisors[0]!.stopRejectsOnce = true;
  lifecycle.setEnabled(false);
  await idle(lifecycle);
  for (let k = 0; k < 3; k++) {
    waits.push(retryIn());
    supervisors[0]!.stopRejectsOnce = true;
    t.mock.timers.tick(waits[k]!);
    await idle(lifecycle);
  }
  assert.deepEqual(waits, [restartDelayMs(0), restartDelayMs(1), restartDelayMs(2)], "the stop's retry never backed off");
});
