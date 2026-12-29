// What a screen is told about a live service before Planning Center has answered.
//
// The hello burst sent null on pco:live and the three recorders' channels until the
// live poller's first read, and null there is an answer: "no service is live". A
// screen that reconnected after a restart in the middle of a service blanked its timer
// on it. It is told nothing until there is an answer, then the answer, null included.
//
// Driven through the real poller, the real server and real clients on both transports.
// Only Planning Center's live read is replaced.

import assert from "node:assert/strict";
import * as http from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { makeLive } from "./fixtures/live-dto.js";
import { setPcoAccount } from "./fixtures/pco-request.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { until } from "./fixtures/within.js";
import { createSseReader } from "./sse-reader.js";

const heard = recordConsole();
tempDataDir("stage-live-first-answer-", { home: true });
const { port } = await import("./fixtures/held-port.js");
process.env.STAGE_UTILITY_FRIENDLY_PORT = "0";

const { RemoteServer } = await import("./remote-server.js");
const { addBroadcastListener } = await import("./broadcaster.js");
const { livePoller } = await import("./live-poller.js");
const { PcoAuthError, pcoHttp } = await import("./pco-http.js");
const { pcoLive } = await import("./pco-live.js");
const { splRecorder } = await import("./spl-recorder.js");
const { stageController } = await import("./stage-controller.js");

const LIVE = ["pco:live", "spl:history", "attendance:history", "service-timeline:history"];
const poller = livePoller as unknown as { answeredFor: unknown; planSettled: boolean };
const ctl = stageController as unknown as { state: Record<string, unknown>; lastLive: unknown; liveStale: boolean };
const server = new RemoteServer();
before(() => server.start());
after(async () => {
  livePoller.stop();
  await server.stop();
});

/** What the other listeners on the bus (the automations, the publishers) hear. */
const bus: string[] = [];
addBroadcastListener((channel) => void (LIVE.includes(channel) && bus.push(channel)));

/** How Planning Center answers the read that is out. */
let answer: { resolve(live: unknown): void; reject(err: Error): void };
/** The plans read, in order. */
const asked: string[] = [];
const follow = (planId: string): void => {
  ctl.state = { ...ctl.state, planId };
  (stageController as unknown as { dropLiveOfLeftPlan(): void }).dropLiveOfLeftPlan();
};

beforeEach((context) => {
  const t = context as import("node:test").TestContext;
  livePoller.stop();
  poller.answeredFor = null;
  poller.planSettled = false;
  setPcoAccount(pcoHttp, "app", "secret");
  ctl.state = { ...ctl.state, planMode: "manual", serviceTypeId: "100", planId: "200" };
  ctl.lastLive = null;
  ctl.liveStale = false;
  bus.length = heard.lines.length = asked.length = 0;
  t.mock.method(pcoLive, "getLive", (_type: string, planId: string) => {
    asked.push(planId);
    return new Promise((resolve, reject) => (answer = { resolve, reject }));
  });
});

interface Client {
  /** Each live channel's payloads since the client connected. */
  got(): Record<string, unknown[]>;
  close(): void;
}

let cids = 0;
/** A stream whose hello burst is in. */
async function stream(): Promise<Client> {
  const reader = createSseReader();
  const frames: { event: string | null; data: string }[] = [];
  const req = http.get({ host: "127.0.0.1", port, path: `/api/events?cid=s-${++cids}` }, (res) => {
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => frames.push(...reader.push(chunk)));
  });
  req.on("error", () => {});
  await until(() => frames.some((f) => f.event === "servicecue:lists"), "no hello burst");
  return {
    got: () => byChannel(frames.map((f) => ({ channel: f.event ?? "", data: JSON.parse(f.data) as unknown }))),
    close: () => void req.destroy(),
  };
}

type Polled = { seq: number; frames: { channel: string; data: unknown }[] };
const poll = async (cid: string, since = ""): Promise<Polled> => (await fetch(`http://127.0.0.1:${port}/api/events/poll?cid=${cid}${since}`)).json() as Promise<Polled>;

function byChannel(frames: { channel: string; data: unknown }[]): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const f of frames) if (LIVE.includes(f.channel)) (out[f.channel] ??= []).push(f.data);
  return out;
}
const NONE = Object.fromEntries(LIVE.map((channel) => [channel, [null]]));

test("nothing is said of a live service until the first answer, which every client is then told", async () => {
  livePoller.start();
  const [s, first] = [await stream(), await poll("p-1")];
  assert.deepEqual(s.got(), {}, "a stream was told there is no service before anybody knew");
  assert.deepEqual(byChannel(first.frames), {}, "a poll client was told so");

  answer.resolve(makeLive());
  await until(() => LIVE.every((channel) => channel in s.got()), "the answer never reached the stream");
  const told = s.got();
  assert.equal((told["pco:live"]!.at(-1) as { mode: string }).mode, "none");
  for (const channel of LIVE.slice(1)) assert.deepEqual(told[channel], [null], channel);
  assert.deepEqual(Object.keys(byChannel((await poll("p-1", `&since=${first.seq}`)).frames)).sort(), [...LIVE].sort());
  assert.deepEqual(bus, ["pco:live"], "a screen's catching up was broadcast as a change");
  assert.deepEqual(heard.text("error").filter((l) => l.startsWith("[live-poller]")), []);
  s.close();
});

test("a record a recorder already holds is sent at once", async (t) => {
  const record = { serviceKey: "k", endedAt: null };
  t.mock.method(splRecorder, "getCurrent", () => record);
  livePoller.start();
  const s = await stream();
  assert.deepEqual(s.got(), { "spl:history": [record] });
  s.close();
});

test("where no answer will come, no service is the answer: Planning Center off, no plan, credentials removed meanwhile", async () => {
  livePoller.start();
  const early = await stream();
  assert.deepEqual(early.got(), {});

  ctl.state = { ...ctl.state, planId: null };
  const noPlan = await stream();
  assert.deepEqual(noPlan.got(), NONE);

  ctl.state = { ...ctl.state, planId: "200" };
  setPcoAccount(pcoHttp, null, null);
  const off = await stream();
  assert.deepEqual(off.got(), NONE);

  // The poller's next read finds nothing to ask, and the first screen is told too.
  livePoller.start();
  await until(() => LIVE.every((channel) => channel in early.got()), "a screen from before the credentials went keeps its service for good");
  assert.deepEqual(early.got(), NONE);
  for (const s of [early, noPlan, off]) s.close();
});

test("a first read that fails ends the hold, said once: who was connected keeps its reading until one succeeds", async () => {
  livePoller.start();
  const early = await stream();
  answer.reject(new Error("Planning Center did not answer"));
  const failed = (): string[] => heard.text("error").filter((l) => /^\[live-poller\] fetch error: Planning Center did not answer; the followed plan has not been read since the start, so screens/.test(l));
  await until(() => failed().length === 1, "the failure was not said");
  assert.deepEqual(early.got(), {}, "a failed read was told as no service");
  const later = await stream();
  assert.deepEqual(later.got(), NONE, "a screen opened in an outage is told what it is today");

  livePoller.start();
  answer.reject(new Error("Planning Center did not answer"));
  livePoller.start();
  answer.resolve(makeLive());
  await until(() => LIVE.every((channel) => channel in early.got()), "the first good answer never reached the screen");
  assert.equal(failed().length, 1);
  for (const s of [early, later]) s.close();
});

test("another plan chosen by the first refresh is unknown until it is read, at once, and then told", async () => {
  livePoller.start();
  answer.resolve(makeLive());
  await until(() => poller.answeredFor !== null, "the restored plan was never answered for");

  follow("210");
  const s = await stream();
  assert.deepEqual(s.got(), {}, "a screen was told the plan just chosen has no service before it was read");
  livePoller.firstRefreshDone();
  assert.deepEqual(asked, ["200", "210"], "the plan chosen waits for the idle cadence");
  answer.resolve(makeLive());
  // The same reading as the plan left had, so the poller has no change to broadcast.
  await until(() => LIVE.every((channel) => channel in s.got()), "the plan chosen was never told");

  // A switch after the start is told as it always was.
  follow("220");
  const later = await stream();
  assert.deepEqual(later.got(), NONE);
  for (const c of [s, later]) c.close();
});

test("the end of the first refresh and the boot's credential check keep a read that is out, and one that failed is asked again", async () => {
  livePoller.start();
  livePoller.ensureReading();
  livePoller.firstRefreshDone();
  assert.deepEqual(asked, ["200"], "the first read was dropped for a second");

  // Refused, so the poller waits five minutes; then a page's own read is answered.
  answer.reject(new PcoAuthError());
  await until(() => ctl.liveStale, "the failure never landed");
  const page = stageController.fetchLive();
  answer.resolve(makeLive());
  await page;
  livePoller.firstRefreshDone();
  assert.deepEqual(asked, ["200", "200", "200"], "the poller sleeps on with nothing read");
});

test("a recording is told once it is resumed, not as none while its recorder reads the disk", async (t) => {
  let resumed = (): void => {};
  let current: unknown = null;
  t.mock.method(splRecorder, "getCurrent", () => current);
  t.mock.method(splRecorder, "onLiveTick", () => new Promise<void>((resolve) => (resumed = resolve)));
  livePoller.start();
  const s = await stream();
  answer.resolve(makeLive());
  await until(() => stageController.getLastLive() !== null, "the reading never landed");
  const meanwhile = await stream();
  assert.equal("spl:history" in meanwhile.got(), false, "told there is no recording while one was being resumed");
  current = { serviceKey: "k", endedAt: null };
  resumed();
  await until(() => "spl:history" in s.got() && "spl:history" in meanwhile.got(), "the recording was never told");
  for (const c of [s, meanwhile]) {
    assert.deepEqual(c.got()["spl:history"], [current]);
    c.close();
  }
});
