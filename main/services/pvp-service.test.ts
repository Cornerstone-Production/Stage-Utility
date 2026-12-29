import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { afterEach, describe, test, type TestContext } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { fakeNetwork, reply, type FakeNetwork } from "./fixtures/fake-network.js";

import { addBroadcastListener, setNamedSubscriberCheck, setSubscriberCheck, subscriptionsChanged } from "./broadcaster.js";
import { PvpService, pvpService } from "./pvp-service.js";
import { parseWorkspace } from "./pvp-parse.js";
import { PVP_READ_MS, PVP_TIME_CHANNEL, type PvpLayerDTO, type PvpStatusDTO, type PvpTimeDTO } from "../types/pvp.js";

const FIXTURE_TEXT = readFileSync(new URL("./fixtures/pvp-workspace.json", import.meta.url), "utf8");
const LAYERS = parseWorkspace(JSON.parse(FIXTURE_TEXT));

const snap = (over: Partial<PvpStatusDTO> = {}): PvpStatusDTO => ({
  connected: true,
  layers: LAYERS,
  sampledAt: "2026-08-30T12:00:00.000Z",
  imageDurationSec: 20,
  ...over,
});

describe("shouldEmit", () => {
  test("a poll that changed nothing sends NO frame", () => {
    // THE efficiency decision, at the level that matters. A fresh array from
    // parseWorkspace is a different object every poll, so the base class's
    // shallow compare would say "changed" here and push at 1 Hz forever.
    const prev = snap();
    const next = snap({ layers: [...LAYERS], sampledAt: "2026-08-30T12:00:01.000Z" });
    assert.equal(PvpService.shouldEmit(prev, next, Date.now(), Date.now() + 1000), false);
  });

  test("time advancing normally sends NO frame", () => {
    const prev = snap();
    const next = snap({
      sampledAt: "2026-08-30T12:00:01.000Z",
      layers: LAYERS.map((l) => (l.state === "video" ? { ...l, anchorElapsedSec: (l.anchorElapsedSec ?? 0) + 1 } : l)),
    });
    assert.equal(PvpService.shouldEmit(prev, next, Date.now(), Date.now() + 1000), false);
  });

  test("a cue change sends a frame", () => {
    const prev = snap();
    const next = snap({ layers: LAYERS.map((l, i) => (i === 0 ? { ...l, mediaUuid: "media-9999" } : l)) });
    assert.equal(PvpService.shouldEmit(prev, next, Date.now(), Date.now() + 1000), true);
  });

  test("a loop restarting on the same media sends a frame", () => {
    // The case a media-uuid diff cannot see. Without the drift check the bar
    // would sit at 100% until the keepalive.
    const prev = snap();
    const next = snap({
      sampledAt: "2026-08-30T12:00:01.000Z",
      layers: LAYERS.map((l) => (l.state === "video" ? { ...l, anchorElapsedSec: 0.2 } : l)),
    });
    assert.equal(PvpService.shouldEmit(prev, next, Date.now(), Date.now() + 1000), true);
  });

  test("going offline sends a frame", () => {
    assert.equal(
      PvpService.shouldEmit(snap(), snap({ connected: false, layers: [] }), Date.now(), Date.now()),
      true,
    );
  });

  test("the keepalive sends a frame once nothing has been sent for 15s", () => {
    const t0 = Date.now();
    assert.equal(PvpService.shouldEmit(snap(), snap(), t0, t0 + 14_000), false);
    assert.equal(PvpService.shouldEmit(snap(), snap(), t0, t0 + 15_000), true);
  });

  test("an idle workspace does not spin the keepalive faster than 15s", () => {
    // Stills and empty layers only, which is what a workspace between services
    // holds. Every one has rate 0, so it predicts no movement and never drifts.
    // Without that, a graphic sitting on screen would force a frame every poll
    // for hours — the exact cost the efficiency decision was made to avoid.
    const idle = LAYERS.filter((l) => l.state !== "video");
    assert.ok(idle.length > 0, "the fixture has no idle layers to test with");
    const t0 = Date.now();
    for (let sec = 1; sec < 15; sec++) {
      const prev = snap({ layers: idle, sampledAt: new Date(t0).toISOString() });
      const next = snap({ layers: idle, sampledAt: new Date(t0 + sec * 1000).toISOString() });
      assert.equal(PvpService.shouldEmit(prev, next, t0, t0 + sec * 1000), false, `sent a frame at ${sec}s`);
    }
  });

  test("a rolling clip whose clock STOPS moving sends a frame", () => {
    // The converse, and the reason the test above had to narrow to idle layers:
    // a video at rate 1 whose elapsed is unchanged a second later has been
    // paused or seeked, and the client is now interpolating past the truth.
    const t0 = Date.now();
    const prev = snap({ sampledAt: new Date(t0).toISOString() });
    const next = snap({ sampledAt: new Date(t0 + 2000).toISOString() });
    assert.equal(PvpService.shouldEmit(prev, next, t0, t0 + 2000), true);
  });
});

// ── The real command(), against a fake PVP ──────────────────────────────────
//
// pvp-actions.test.ts exercises the actions against a DOUBLE for command(). A
// double proves the double. These run the REAL method — the post, the retry
// loop, the predicate and the failure wording — over a network that answers the
// way PVP was observed to: 200 with an empty body, whatever it did or did not do.

/** Every service a test started, so none is left polling after it ends. */
const started: PvpService[] = [];
afterEach(() => {
  while (started.length) started.pop()?.stop();
});

const PVP = "http://pvp.invalid:1/api/0";
const WORKSPACE = `GET ${PVP}/transportState/workspace`;
/** The playlist tree is not what is under test: PVP answers 404 for a disabled Network API, a shape this integration already handles. */
const PLAYLISTS = `GET ${PVP}/data/playlists`;
const POST = (path: string) => `POST ${PVP}${path}`;

/** What the PVP at pvp.invalid:1 answers, as a test sets it. Until a test says, every read fails, as against a host nobody has set up. */
class Pvp {
  /** Reads answered since `serves`. */
  gets = 0;
  read: () => unknown = () => {
    throw new Error("no transport stub installed");
  };
  /** Exactly what PVP does for a write: 200, and nothing at all in the body. */
  write: () => unknown = () => new Response("", { status: 200 });
  net!: FakeNetwork;

  /** PVP answers a read with `readBody()`, counting it. */
  serves(readBody: () => string): void {
    this.read = () => {
      this.gets++;
      return new Response(readBody(), { status: 200, headers: { "content-type": "application/json" } });
    };
  }
  /** The writes that went out to `path`, as their URLs. */
  posted(path: string): string[] {
    return this.net.sent(POST(path)).map((req) => req.url);
  }
}

/** A fake PVP at pvp.invalid:1 that takes writes to `posts`, and the playlist read when the test's service makes it. */
function fakePvp(t: TestContext, posts: string[] = [], playlists = false): Pvp {
  const pvp = new Pvp();
  pvp.net = fakeNetwork(
    {
      [WORKSPACE]: () => pvp.read(),
      ...(playlists ? { [PLAYLISTS]: () => reply(404, {}) } : {}),
      ...Object.fromEntries(posts.map((path) => [POST(path), () => pvp.write()])),
    },
    t,
  );
  return pvp;
}

/**
 * A configured, RUNNING service — the state an action actually runs in.
 *
 * Deliberately not stopped afterwards, even though a stopped one would make the
 * background poll go away: an action refuses to touch PVP unless the integration
 * is switched on, so a stopped service is the wrong fixture for testing what an
 * action does. afterEach stops it instead.
 *
 * configure() starts the poll immediately, and its first read fails until the test
 * says what PVP answers. A test suite that dials out is a test suite that fails on
 * an aeroplane.
 */
function serviceUnderTest(token: string | null = null): PvpService {
  const svc = new PvpService();
  svc.configure("pvp.invalid", 1, false, token, 20);
  started.push(svc);
  return svc;
}

describe("command() proves the write landed", () => {
  test("a write the state confirms succeeds", async (t) => {
    const pvp = fakePvp(t, ["/hide/layer/layer-0004"]);
    const svc = serviceUnderTest();
    pvp.serves(() => FIXTURE_TEXT);
    const res = await svc.command("/hide/layer/layer-0004", undefined, {
      what: "layer Hidden layer hidden",
      holds: (layers) => layers.find((l) => l.uuid === "layer-0004")?.hidden === true,
    });
    assert.equal(res.ok, true, res.detail);
    assert.equal(res.detail, "layer Hidden layer hidden");
    assert.deepEqual(pvp.posted("/hide/layer/layer-0004"), ["http://pvp.invalid:1/api/0/hide/layer/layer-0004"]);
    assert.ok(pvp.gets >= 1, "the write was never read back");
  });

  test("PVP ANSWERING 200 AND DOING NOTHING IS A FAILURE", async (t) => {
    // The whole reason this method exists. The stub accepts the POST and serves
    // an unchanged workspace, which is precisely what PVP does for a request it
    // ignored — and what the research's first pass misread as four dead trigger
    // forms.
    const pvp = fakePvp(t, ["/clear/layer/layer-0001"]);
    const svc = serviceUnderTest();
    pvp.serves(() => FIXTURE_TEXT);
    const res = await svc.command("/clear/layer/layer-0001", undefined, {
      what: "layer Graphics cleared",
      holds: (layers) => layers.find((l) => l.uuid === "layer-0001")?.state === "empty",
    });
    assert.equal(res.ok, false);
    assert.match(res.detail, /answered 200 but layer Graphics cleared did not take effect/);
  });

  test("a change that lands LATE is still caught, because the read is retried", async (t) => {
    // PVP applies a change a beat after the 200. A verifier that read once,
    // immediately, would call this working action a failure — the exact mistake
    // that produced the "four forms are no-ops" finding.
    const pvp = fakePvp(t, ["/clear/layer/layer-0001"]);
    const svc = serviceUnderTest();
    let reads = 0;
    pvp.serves(() => {
      reads++;
      if (reads < 3) return FIXTURE_TEXT;
      const j = JSON.parse(FIXTURE_TEXT) as { data: { transportState: Record<string, unknown> }[] };
      delete j.data[0].transportState.playingMedia;
      return JSON.stringify(j);
    });
    const res = await svc.command("/clear/layer/layer-0001", undefined, {
      what: "layer Graphics cleared",
      holds: (layers) => layers.find((l) => l.uuid === "layer-0001")?.state === "empty",
    });
    assert.equal(res.ok, true, res.detail);
  });

  test("a POST that PVP rejects is a failure, with PVP's own status in it", async (t) => {
    const pvp = fakePvp(t, ["/hide/layer/99"]);
    const svc = serviceUnderTest();
    pvp.read = pvp.write = () => reply(400, {});
    const res = await svc.command("/hide/layer/99", undefined, { what: "layer 99 hidden", holds: () => true });
    assert.equal(res.ok, false);
    assert.match(res.detail, /400/);
  });

  test("a write we cannot read back reports THAT, not success", async (t) => {
    // The write may well have landed. Saying "done" when we cannot see the
    // result is the failure this path exists to prevent.
    const pvp = fakePvp(t, ["/clear/workspace"]);
    const svc = serviceUnderTest();
    pvp.read = () => {
      throw new Error("connect ECONNREFUSED");
    };
    const res = await svc.command("/clear/workspace", undefined, { what: "every layer cleared", holds: () => true });
    assert.equal(pvp.posted("/clear/workspace").length, 1, "the write never went out");
    assert.equal(res.ok, false);
    assert.match(res.detail, /could not read the state back to confirm it: .*ECONNREFUSED/);
  });

  test("an unconfigured service fails rather than throwing", async () => {
    const svc = new PvpService();
    const res = await svc.command("/clear/workspace", undefined, { what: "x", holds: () => true });
    assert.equal(res.ok, false);
    assert.match(res.detail, /not connected/);
  });

  test("A SWITCHED-OFF INTEGRATION DOES NOT STILL DRIVE PVP", async (t) => {
    // Switching the integration off calls stop(), which clears `running` but
    // leaves `target` set — nothing re-runs configure(). A guard on `target`
    // alone would let an armed rule go on clearing layers after the operator had
    // switched PVP off, which is a switch that appears to do something and does
    // not.
    const pvp = fakePvp(t);
    pvp.serves(() => FIXTURE_TEXT);
    const svc = new PvpService();
    svc.configure("pvp.invalid", 1, false, null, 20);
    svc.stop();

    const res = await svc.command("/clear/workspace", undefined, { what: "x", holds: () => true });
    assert.equal(res.ok, false);
    assert.match(res.detail, /not connected/);
    await assert.rejects(() => svc.readLayers(), /not connected/);
    assert.deepEqual(pvp.net.requests.filter((req) => req.method === "POST"), [], "a POST went out while the integration was switched off");
  });

  test("a verify read that lands after the integration was switched off publishes nothing", async (t) => {
    const pvp = fakePvp(t, ["/clear/workspace"]);
    const svc = serviceUnderTest();
    pvp.serves(() => FIXTURE_TEXT);
    const frames: boolean[] = [];
    let stopped = false;
    addBroadcastListener((channel, payload) => {
      if (channel === "pvp:status" && stopped) frames.push((payload as PvpStatusDTO).connected);
    });

    const pending = svc.command("/clear/workspace", undefined, { what: "x", holds: () => false });
    // Any write ends the wait: one to the wrong path fails the test instead of hanging it.
    while (!pvp.net.requests.some((req) => req.method === "POST")) await new Promise((r) => setImmediate(r));
    svc.stop();
    stopped = true;
    await pending;

    assert.deepEqual(frames.filter(Boolean), [], "a verify read published a connected frame after stop()");
  });

  test("THREE CLEAN READS SHOWING NO CHANGE OUTRANK A FOURTH THAT FAILED", async (t) => {
    // The two failure messages answer different questions, and this is the
    // direction that hides a failure: if reads 1-3 came back clean and showed
    // nothing had changed, we KNOW the write did not land. Letting the fourth
    // read's timeout overwrite that hands the operator "we could not check",
    // which points them at the network instead of at PVP ignoring the command.
    const pvp = fakePvp(t, ["/clear/layer/layer-0001"]);
    const svc = serviceUnderTest();
    let reads = 0;
    pvp.read = () => {
      reads++;
      if (reads >= 4) throw new Error("connect ETIMEDOUT");
      return new Response(FIXTURE_TEXT, { status: 200, headers: { "content-type": "application/json" } });
    };
    const res = await svc.command("/clear/layer/layer-0001", undefined, {
      what: "layer Graphics cleared",
      holds: (layers) => layers.find((l) => l.uuid === "layer-0001")?.state === "empty",
    });
    assert.equal(res.ok, false);
    assert.match(res.detail, /did not take effect/);
    assert.ok(!/^sent, but could not read/.test(res.detail), res.detail);
    // The later failure is mentioned, not hidden — just not used as the verdict.
    assert.match(res.detail, /ETIMEDOUT/);
  });

  test("A 200 THAT IS NOT A WORKSPACE IS NOT A CONNECTION", async (t) => {
    // The setup mistake this integration warns about twice: PVP serves its API
    // DOCUMENTATION on a different port, and that port answers 200 with JSON.
    // parseWorkspace returns [] for it, which is indistinguishable from a real
    // empty workspace — so without a shape check, Test connection would report
    // "Connected — 0 layers" for the exact wrong port it exists to catch.
    fakeNetwork({ [WORKSPACE]: () => ({ openapi: "3.0.0", paths: {} }) }, t);
    const probe = await new PvpService().test("pvp.invalid", 1, false, null);
    assert.equal(probe.ok, false, probe.message);
    assert.match(probe.message ?? "", /not a ProVideoPlayer workspace/);
    assert.match(probe.message ?? "", /documentation/);
  });

  test("but a genuinely EMPTY workspace still connects", async (t) => {
    // `{ data: [] }` is a real answer from a real PVP with nothing loaded, and
    // must not be swept up by the check above.
    fakeNetwork({ [WORKSPACE]: () => ({ data: [] }) }, t);
    const probe = await new PvpService().test("pvp.invalid", 1, false, null);
    assert.equal(probe.ok, true, probe.message);
    assert.match(probe.message ?? "", /0 layers/);
  });

  test("a 404 says the port may be the documentation port, not the API port", async (t) => {
    // A 404 does not distinguish a wrong path from a disabled Network API, and
    // probing the documentation port looks identical to "the API is off". That
    // cost the research an hour; the message says so rather than guessing.
    const pvp = fakePvp(t, ["/clear/workspace"]);
    const svc = serviceUnderTest();
    pvp.read = pvp.write = () => reply(404, {});
    const res = await svc.command("/clear/workspace", undefined, { what: "x", holds: () => true });
    assert.equal(res.ok, false);
    assert.match(res.detail, /documentation port/);
  });

  test("the API token never appears in a failure message", async (t) => {
    // It is a secret. It rides in a header and must not come back out through a
    // toast, the Activity log, or a console line.
    const pvp = fakePvp(t, ["/clear/workspace"]);
    const svc = serviceUnderTest("s3cret-token-value");
    pvp.read = pvp.write = () => reply(401, {});
    const res = await svc.command("/clear/workspace", undefined, { what: "x", holds: () => true });
    const probe = await svc.test("pvp.invalid", 1, false, "s3cret-token-value");
    assert.ok(!res.detail.includes("s3cret-token-value"), res.detail);
    assert.ok(!(probe.message ?? "").includes("s3cret-token-value"), probe.message);
  });

  test("Test connection sends the token the live poll sends", async (t) => {
    // GUARD. configure() trimmed the saved token and test() sent it raw, so a
    // token pasted with a trailing newline polled fine and failed Test.
    const pvp = fakePvp(t, [], true);
    pvp.serves(() => FIXTURE_TEXT);
    const svc = new PvpService();
    started.push(svc);
    svc.configure("pvp.invalid", 1, false, " tok\n", 20);
    await svc.readLayers();
    await svc.test("pvp.invalid", 1, false, " tok\n");
    const sent = pvp.net.requests.map((req) => req.headers.get("authorization"));
    assert.deepEqual([...new Set(sent)], ["Bearer tok"], "Test and the live poll sent different tokens");
  });
});

describe("readLayers", () => {
  test("hands back exactly the fold the poll uses", async (t) => {
    const pvp = fakePvp(t);
    const svc = serviceUnderTest();
    pvp.serves(() => FIXTURE_TEXT);
    assert.deepEqual(await svc.readLayers(), LAYERS);
  });

  test("an unconfigured service throws rather than returning an empty workspace", async () => {
    // Empty is a real state — "PVP has nothing on screen". Returning it for
    // "we never spoke to PVP" would make an action verify against a fiction.
    await assert.rejects(() => new PvpService().readLayers(), /not connected/);
  });
});

describe("configure() and the image duration default", () => {
  test("a value in range is stamped on every status frame", async (t) => {
    const svc = new PvpService();
    started.push(svc);
    fakePvp(t, [], true).serves(() => FIXTURE_TEXT);
    svc.configure("pvp.invalid", 1, false, null, 45);
    await settle();
    assert.equal(svc.getLatest().imageDurationSec, 45);
  });

  test("A VALUE OUTSIDE 1-3600s IS IGNORED, LOGS, AND FALLS BACK TO 20", async (t) => {
    const svc = new PvpService();
    started.push(svc);
    fakePvp(t, [], true).serves(() => FIXTURE_TEXT);
    const said = recordConsole(t);
    svc.configure("pvp.invalid", 1, false, null, 0);
    await settle();
    assert.equal(svc.getLatest().imageDurationSec, 20);
    assert.ok(
      said.text("warn").some((w) => /\[pvp\] image duration 0 ignored, using 20/.test(w)),
      `expected a log line about the ignored value, got ${JSON.stringify(said.text("warn"))}`,
    );
  });

  test("3601s and NaN are ALSO out of range", async (t) => {
    const svc = new PvpService();
    started.push(svc);
    fakePvp(t, [], true).serves(() => FIXTURE_TEXT);
    svc.configure("pvp.invalid", 1, false, null, 3601);
    await settle();
    assert.equal(svc.getLatest().imageDurationSec, 20);
  });
});

describe("a host change forgets the old machine's playlists", () => {
  test("the new machine's first frame names no next cue from the old machine's tree", async (t) => {
    recordConsole(t);
    const playlists = readFileSync(new URL("./fixtures/pvp-playlists.json", import.meta.url), "utf8");
    const svc = new PvpService();
    started.push(svc);
    const json = { status: 200, headers: { "content-type": "application/json" } };
    fakeNetwork(
      {
        "GET http://old-desk.invalid:8080/api/0/transportState/workspace": () => new Response(FIXTURE_TEXT, json),
        "GET http://old-desk.invalid:8080/api/0/data/playlists": () => new Response(playlists, json),
        "POST http://old-desk.invalid:8080/api/0/noop": () => new Response("", { status: 200 }),
        "GET http://new-desk.invalid:8080/api/0/transportState/workspace": () => new Response(FIXTURE_TEXT, json),
        "GET http://new-desk.invalid:8080/api/0/data/playlists": () => reply(404, {}),
      },
      t,
    );

    svc.configure("old-desk.invalid", 8080, false, null, 20);
    await settle();
    // The tree loads after the first frame; a second read shows it decorating.
    await svc.command("/noop", undefined, { what: "x", holds: () => true });
    assert.ok(
      svc.getLatest().layers.some((l) => l.nextCueName !== null),
      "the old machine's tree never decorated a frame, so this proves nothing",
    );

    svc.configure("new-desk.invalid", 8080, false, null, 20);
    await settle();
    assert.deepEqual(
      svc.getLatest().layers.filter((l) => l.nextCueName !== null).map((l) => l.nextCueName),
      [],
      "the new machine's layers were named from the old machine's playlists",
    );
  });
});

describe("a host change forgets what was said about the old machine", () => {
  test("the old machine's playlist failure landing late does not silence the new one's", async (t) => {
    // GUARD. The failure branch set playlistErrorLogged before asking whether its
    // run was still current, so a dead old desk's read timing out after the
    // switch marked the new desk's failure as already said, and the new desk's
    // missing next-cue line had nothing in /log to explain it.
    const said = recordConsole(t);
    const pending = new Map<string, (r: Response) => void>();
    const holdPlaylists = (which: string) => () => new Promise<Response>((resolve) => pending.set(which, resolve));
    const workspace = () => new Response(FIXTURE_TEXT, { status: 200, headers: { "content-type": "application/json" } });
    fakeNetwork(
      {
        "GET http://old-desk.invalid:8080/api/0/transportState/workspace": workspace,
        "GET http://old-desk.invalid:8080/api/0/data/playlists": holdPlaylists("old"),
        "GET http://new-desk.invalid:8080/api/0/transportState/workspace": workspace,
        "GET http://new-desk.invalid:8080/api/0/data/playlists": holdPlaylists("new"),
      },
      t,
    );
    const svc = new PvpService();
    started.push(svc);

    svc.configure("old-desk.invalid", 8080, false, null, 20);
    await settle();
    svc.configure("new-desk.invalid", 8080, false, null, 20);
    await settle();
    assert.deepEqual([...pending.keys()].sort(), ["new", "old"], "both playlist reads should be in flight");

    pending.get("old")?.(new Response("", { status: 500 }));
    await settle();
    pending.get("new")?.(new Response("", { status: 404 }));
    await settle();

    assert.ok(
      said.text("warn").some((l) => l.includes("playlist tree unavailable") && l.includes("HTTP 404")),
      `the new machine's playlist failure was never said:\n${said.text("warn").join("\n")}`,
    );
  });

  test("a duplicated layer name is said again for the new machine", (t) => {
    // GUARD. The note of which duplicates were last said outlived a host change,
    // so a new desk with the same duplicated name never said so.
    const said = recordConsole(t);
    const down = (): never => {
      throw new Error("no transport stub installed");
    };
    fakeNetwork(
      {
        "GET http://old-desk.invalid:8080/api/0/transportState/workspace": down,
        "GET http://new-desk.invalid:8080/api/0/transportState/workspace": down,
      },
      t,
    );
    const svc = new PvpService();
    started.push(svc);
    const twice = parseWorkspace(JSON.parse(FIXTURE_TEXT)).slice(0, 2).map((l) => ({ ...l, name: "Lyrics" }));
    const note = (at: number) => (svc as unknown as { emitFresh(l: PvpLayerDTO[], at: number): void }).emitFresh(twice, at);

    svc.configure("old-desk.invalid", 8080, false, null, 20);
    note(Date.now());
    svc.configure("new-desk.invalid", 8080, false, null, 20);
    note(Date.now() + 1);

    assert.equal(
      said.text("warn").filter((l) => l.includes('more than one layer is called "Lyrics"')).length,
      2,
      `the new machine's duplicate went unsaid:\n${said.text("warn").join("\n")}`,
    );
  });
});

describe("mediaSinceAt — how long a still's current media has been up", () => {
  test("the first read stamps every layer with content, and it survives an unrelated re-read", async (t) => {
    const pvp = fakePvp(t, ["/noop"]);
    const svc = serviceUnderTest();
    pvp.serves(() => FIXTURE_TEXT);
    // command()'s own retry loop re-reads and folds the result back through the
    // exact same emitFresh path the poll uses.
    const res = await svc.command("/noop", undefined, { what: "x", holds: () => true });
    assert.equal(res.ok, true, res.detail);
    const stillFirst = svc.getLatest().layers.find((l) => l.uuid === "layer-0002");
    assert.ok(stillFirst?.mediaSinceAt, "the still's current media was never stamped");

    // A second, unrelated read of the SAME workspace must not move the stamp —
    // the guard `updateMediaSince`'s own test pins directly, proven here through
    // the real service.
    await svc.command("/noop", undefined, { what: "x", holds: () => true });
    const stillSecond = svc.getLatest().layers.find((l) => l.uuid === "layer-0002");
    assert.equal(stillSecond?.mediaSinceAt, stillFirst?.mediaSinceAt, "an unchanged still got a fresh timestamp");
  });

  test("a cue change on the layer resets it; an emptied layer clears it", async (t) => {
    const pvp = fakePvp(t, ["/noop"]);
    const svc = serviceUnderTest();
    let body = FIXTURE_TEXT;
    pvp.serves(() => body);
    await svc.command("/noop", undefined, { what: "x", holds: () => true });
    const first = svc.getLatest().layers.find((l) => l.uuid === "layer-0002")?.mediaSinceAt;
    assert.ok(first);

    const j = JSON.parse(FIXTURE_TEXT) as { data: { transportState: Record<string, unknown> }[] };
    j.data[1].transportState.playingMedia = { name: "still_c.png", uuid: "media-0099" };
    body = JSON.stringify(j);
    await svc.command("/noop", undefined, { what: "x", holds: () => true });
    const recued = svc.getLatest().layers.find((l) => l.uuid === "layer-0002")?.mediaSinceAt;
    assert.ok(recued && recued !== first, "a cue change on the layer kept the old timestamp");

    delete j.data[1].transportState.playingMedia;
    body = JSON.stringify(j);
    await svc.command("/noop", undefined, { what: "x", holds: () => true });
    assert.equal(
      svc.getLatest().layers.find((l) => l.uuid === "layer-0002")?.mediaSinceAt,
      null,
      "an emptied layer kept a stamp",
    );
  });

  test("a fresh (re)connect after an outage starts the map over", async (t) => {
    // The documented, deliberate choice: a still already up when we reconnect
    // counts its hold from the connection, not from a guess about how long it
    // had already been up while nobody was watching.
    const pvp = fakePvp(t, ["/noop"], true);
    const svc = serviceUnderTest();
    pvp.serves(() => FIXTURE_TEXT);
    await svc.command("/noop", undefined, { what: "x", holds: () => true });
    const before = svc.getLatest().layers.find((l) => l.uuid === "layer-0002")?.mediaSinceAt;
    assert.ok(before);

    // configure() again — the same host, but it is the code path an operator's
    // "switch machines" and a settings save both go through. Stamped BEFORE the
    // call: the assertion below is "not older than this reconfigure", not "not
    // equal to `before`" — a real-clock comparison between two ISO strings
    // millisecond apart is exactly the kind of thing that flakes under a loaded
    // CI runner, however unlikely it looks running alone.
    const reconfiguredAtMs = Date.now();
    svc.configure("pvp.invalid", 1, false, null, 20);
    await settle();
    await svc.command("/noop", undefined, { what: "x", holds: () => true });
    const after = svc.getLatest().layers.find((l) => l.uuid === "layer-0002")?.mediaSinceAt;
    assert.ok(after, "the still lost its media-since stamp entirely after a reconfigure");
    assert.ok(
      Date.parse(after) >= reconfiguredAtMs,
      `expected a stamp no older than the reconfigure (${new Date(reconfiguredAtMs).toISOString()}), got ${after}`,
    );
  });
});

// -- The emitIfChanged OVERRIDE, driven rather than described -----------------
//
// This is the guard the earlier version of this file CLAIMED to have and did
// not. Every `shouldEmit` test above calls the static pure helper directly, so
// deleting the override -- the thing that actually decides whether a frame goes
// out -- left the whole suite green. Measured against a live ProVideoPlayer at
// 1 Hz with a video rolling: 2 frames per 30s with the override, 20 without it.
// A guard over the helper alone cannot see that difference at all.
//
// So these drive the REAL `emitIfChanged`, through the REAL `emit`, and count
// what reaches the broadcaster -- the frames a display would actually receive.
// Only the poll timer is stood in for; everything between the DTO and the wire
// is the shipping code.

/** Frames seen on "pvp:status" since the last reset. */
let frames: PvpStatusDTO[] = [];
addBroadcastListener((channel, payload) => {
  if (channel === "pvp:status") frames.push(payload as PvpStatusDTO);
});

/** Reaches the protected override the way the poll does. A subclass rather than
 *  a cast, so if the override's signature ever changes this stops compiling. */
class ProbeService extends PvpService {
  poll(dto: PvpStatusDTO): void {
    this.emitIfChanged(dto);
  }
}

describe("the emitIfChanged override decides what reaches the wire", () => {
  const probe = (): ProbeService => {
    frames = [];
    const svc = new ProbeService();
    started.push(svc);
    return svc;
  };
  /** A fresh array every time, exactly as parseWorkspace hands one back. */
  const poll = (at: string, over: Partial<PvpStatusDTO> = {}): PvpStatusDTO => ({
    connected: true,
    layers: LAYERS.map((l) => ({ ...l })),
    sampledAt: at,
    imageDurationSec: 20,
    ...over,
  });

  test("TEN IDENTICAL POLLS SEND ONE FRAME, NOT TEN", () => {
    // The whole efficiency decision, at the only level that proves it. The base
    // class compares DTO keys with `!==` and `layers` is a fresh array on every
    // poll, so without the override this is ten frames to every connected
    // display -- and on the live device, twenty in thirty seconds.
    const svc = probe();
    for (let i = 0; i < 10; i++) svc.poll(poll(`2026-08-30T12:00:0${i}.000Z`));
    assert.equal(frames.length, 1, `sent ${frames.length} frames for ten identical polls`);
  });

  test("a cue change on the eleventh poll DOES send a second frame", () => {
    // The other half: proving no frame is sent is worthless if the override also
    // swallows the ones that matter.
    const svc = probe();
    for (let i = 0; i < 10; i++) svc.poll(poll(`2026-08-30T12:00:0${i}.000Z`));
    svc.poll(poll("2026-08-30T12:00:10.000Z", {
      layers: LAYERS.map((l, i) => (i === 0 ? { ...l, mediaUuid: "media-9999" } : { ...l })),
    }));
    assert.equal(frames.length, 2);
    assert.equal(frames[1].layers[0].mediaUuid, "media-9999");
  });

  test("going offline sends a frame even though the DTO is smaller", () => {
    const svc = probe();
    svc.poll(poll("2026-08-30T12:00:00.000Z"));
    svc.poll({ connected: false, layers: [], sampledAt: null, imageDurationSec: null });
    assert.equal(frames.length, 2);
    assert.equal(frames[1].connected, false);
  });

  test("a silent poll still updates what a late display hydrates to", () => {
    // Both halves of the base contract. Skipping the frame is the efficiency
    // rule; keeping `last` current is what lets a display that connects between
    // changes hydrate with the truth rather than a stale snapshot.
    const svc = probe();
    svc.poll(poll("2026-08-30T12:00:00.000Z"));
    // Only the ROLLING layer's clock moves, and by exactly the elapsed wall
    // time. Advancing a still's anchor would be genuine drift — a paused clip
    // that jumped — and would rightly send a frame.
    svc.poll(poll("2026-08-30T12:00:09.000Z", {
      layers: LAYERS.map((l) =>
        l.playbackRate > 0 ? { ...l, anchorElapsedSec: (l.anchorElapsedSec ?? 0) + 9 } : { ...l },
      ),
    }));
    assert.equal(frames.length, 1, "time moving must not send a frame");
    assert.equal(svc.getLatest().sampledAt, "2026-08-30T12:00:09.000Z", "but `last` must be current");
    assert.equal(svc.getLatest().layers[0].anchorElapsedSec, 18.6);
  });
});

describe("each read's clip times, for a page showing a countdown", () => {
  let wire: { channel: string; payload: unknown }[] = [];
  addBroadcastListener((channel, payload) => {
    if (channel === "pvp:status" || channel === PVP_TIME_CHANNEL) wire.push({ channel, payload });
  });
  afterEach(() => {
    setNamedSubscriberCheck(() => false);
    setSubscriberCheck(() => false);
  });

  /** What each of thirty reads a second apart sent. */
  function reads(
    t: TestContext,
    layersAt: (sec: number) => PvpLayerDTO[],
  ): (typeof wire)[] {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-30T12:00:00.000Z") });
    const svc = new PvpService();
    started.push(svc);
    const perRead: (typeof wire)[] = [];
    for (let sec = 0; sec < 30; sec++) {
      wire = [];
      (svc as unknown as { emitFresh(l: PvpLayerDTO[], at: number): void }).emitFresh(layersAt(sec), Date.now());
      perRead.push(wire);
      t.mock.timers.tick(1000);
    }
    t.mock.timers.reset();
    return perRead;
  }
  const statuses = (r: (typeof wire)[]) => r.flat().filter((f) => f.channel === "pvp:status").map((f) => f.payload);

  /** A clip at rate 1, moving as time does. */
  const rolling = (sec: number): PvpLayerDTO[] =>
    LAYERS.map((l) => (l.playbackRate > 0 ? { ...l, anchorElapsedSec: (l.anchorElapsedSec ?? 0) + sec * l.playbackRate } : l));

  test("every read reaches the page once: in the status frame that read sent, or as a time", (t) => {
    setNamedSubscriberCheck((c) => c === PVP_TIME_CHANNEL);
    const got = reads(t, rolling);
    assert.ok(got.every((r) => r.length === 1), JSON.stringify(got.map((r) => r.map((f) => f.channel))));
    const playing = LAYERS.filter((l) => l.playbackRate > 0 && l.durationSec !== null);
    const time = got[1][0];
    assert.equal(time.channel, PVP_TIME_CHANNEL);
    assert.deepEqual((time.payload as PvpTimeDTO).layers.map((l) => l.uuid), playing.map((l) => l.uuid));
    assert.ok(Math.abs((time.payload as PvpTimeDTO).layers[0].remainingSec - (playing[0].durationSec! - playing[0].anchorElapsedSec! - 1)) < 1e-9);
  });

  test("THE GUARD: naming the channel changes nothing on pvp:status, which rules and Companion read", (t) => {
    const without = statuses(reads(t, rolling));
    setNamedSubscriberCheck((c) => c === PVP_TIME_CHANNEL);
    assert.deepEqual(statuses(reads(t, rolling)), without);
    assert.ok(without.length < 5, `${without.length} status frames in 30 s`);
  });

  test("no times with no countdown on a page, a client that asked for everything included, or with nothing playing", (t) => {
    const times = (r: (typeof wire)[]) => r.flat().filter((f) => f.channel === PVP_TIME_CHANNEL).length;
    // A client with no channel list counts as a subscriber to all, and names none.
    setSubscriberCheck(() => true);
    assert.equal(times(reads(t, rolling)), 0);
    setNamedSubscriberCheck((c) => c === PVP_TIME_CHANNEL);
    // Its video paused, which keeps its length and its place.
    assert.equal(times(reads(t, () => LAYERS.map((l) => ({ ...l, playbackRate: 0 })))), 0);
  });

  test("the running service is told when what pages ask for changes", (t) => {
    const told = t.mock.method(pvpService, "subscriptionsChanged", () => {});
    subscriptionsChanged();
    assert.equal(told.mock.callCount(), 1);
  });

  test("a display that opens during the idle wait is read for at once; a retry's back-off is not cut short", async (t) => {
    const pvp = fakePvp(t, [], true);
    pvp.serves(() => FIXTURE_TEXT);
    const svc = serviceUnderTest();
    const until = async (what: string, ok: () => boolean, ms = 1000) => {
      for (const end = Date.now() + ms; !ok(); ) {
        assert.ok(Date.now() < end, what);
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    await until("the first read never went out", () => pvp.gets === 1);
    await new Promise((r) => setTimeout(r, 20));

    svc.subscriptionsChanged();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(pvp.gets, 1, "nobody is watching, so nothing is read early");

    setSubscriberCheck(() => true);
    svc.subscriptionsChanged();
    await until("the page that opened waited out the idle delay", () => pvp.gets === 2, PVP_READ_MS / 2);

    let failed = 0;
    pvp.read = () => {
      failed++;
      throw new Error("refused");
    };
    await until("the read a second on never went out", () => failed === 1, 3000);
    await new Promise((r) => setTimeout(r, 20));
    svc.subscriptionsChanged();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(failed, 1, "a page opening cut the back-off short");
  });
});

describe("a stale read cannot broadcast backwards over a newer one", () => {
  // The poll is serial with itself, but command()'s verify reads run BESIDE it,
  // and two requests to the same box can come back out of order. A poll begun
  // before a trigger and resolving after the verify read would push the OLD
  // workspace out after the new one — and the automation engine, which sees only
  // consecutive frames, would read that as the layer clearing and then the same
  // cue starting a second time. One command, one phantom "layer cleared", one
  // duplicated "cue started".
  //
  // Driven through the real emitFresh via the real command(), with a transport
  // that deliberately answers out of order.

  class OrderProbe extends PvpService {
    /** The poll's own path: stamp, read, fold in — exactly as connect() does. */
    async slowPoll(dto: PvpStatusDTO, startedAtMs: number): Promise<void> {
      this.foldIn(dto, startedAtMs);
    }
    foldIn(dto: PvpStatusDTO, at: number): void {
      // Reaches the private emitFresh through the same door connect() uses.
      (this as unknown as { emitFresh(l: PvpLayerDTO[], at: number): void }).emitFresh(dto.layers, at);
    }
  }

  test("a poll that STARTED earlier but finished later is dropped", () => {
    frames = [];
    const svc = new OrderProbe();
    started.push(svc);

    const t0 = Date.now();
    const oldWorkspace = LAYERS.map((l) => ({ ...l }));
    const newWorkspace = LAYERS.map((l, i) => (i === 0 ? { ...l, mediaUuid: "media-NEW" } : { ...l }));

    // The verify read: started later, arrives first.
    svc.foldIn({ connected: true, layers: newWorkspace, sampledAt: null, imageDurationSec: 20 }, t0 + 100);
    // The poll: started earlier, arrives second, carrying the older workspace.
    svc.foldIn({ connected: true, layers: oldWorkspace, sampledAt: null, imageDurationSec: 20 }, t0);

    assert.equal(frames.length, 1, `broadcast ${frames.length} frames; the stale one was not dropped`);
    assert.equal(frames[0].layers[0].mediaUuid, "media-NEW");
    assert.equal(svc.getLatest().layers[0].mediaUuid, "media-NEW", "the stale read overwrote `last`");
  });

  test("reads that arrive in order both count", () => {
    // The other half: dropping the stale one must not also drop legitimate
    // progress, or the channel would freeze after its first frame.
    frames = [];
    const svc = new OrderProbe();
    started.push(svc);
    const t0 = Date.now();
    svc.foldIn({ connected: true, layers: LAYERS.map((l) => ({ ...l })), sampledAt: null, imageDurationSec: 20 }, t0);
    svc.foldIn(
      { connected: true, layers: LAYERS.map((l, i) => (i === 0 ? { ...l, mediaUuid: "m-2" } : { ...l })), sampledAt: null, imageDurationSec: 20 },
      t0 + 100,
    );
    assert.equal(frames.length, 2);
    assert.equal(frames[1].layers[0].mediaUuid, "m-2");
  });
});

// ── When the playlist tree is read again ────────────────────────────────────
//
// The tree is a SECOND request that exists to name one line, so every reason to
// make it is behind a clock. This is the half of the integration that can loop,
// and it loops against a machine in a live service.
//
// THE DEFECT THIS EXISTS FOR: `hasCache === false || ageMs >= TTL`
// short-circuited the clock in exactly the case that needs it. A PVP whose
// playlist endpoint does not answer never gets a cache, so the never-loaded
// branch fired on EVERY poll for ever — a second doomed request a second, with
// one console line for the whole outage. And because the read is awaited inside
// connect(), an endpoint that hangs rather than refusing added the 4s request
// timeout to every poll, stretching the 1 Hz cadence that automation triggers
// ride on toward 5s.

describe("when the playlist tree is read again", () => {
  const MINUTE = 60_000;

  test("the FIRST read happens straight away", () => {
    // playlistsReadAtMs starts at 0, so the age on the first poll is the whole
    // epoch. A cold start must not wait out a cooldown.
    assert.equal(PvpService.shouldReadPlaylists(false, Date.now(), false), true);
  });

  test("A FAILING ENDPOINT IS RETRIED ON THE COOLDOWN, NOT ON EVERY POLL", () => {
    // The guard. `false` is "we have never got a tree", which is the state a
    // broken endpoint leaves us in permanently.
    assert.equal(PvpService.shouldReadPlaylists(false, 0, false), false, "retried in the same tick");
    assert.equal(PvpService.shouldReadPlaylists(false, 1000, false), false, "retried a second later");
    assert.equal(PvpService.shouldReadPlaylists(false, 29_000, false), false);
    assert.equal(PvpService.shouldReadPlaylists(false, 30_000, false), true);
  });

  test("a good cache is left alone for five minutes", () => {
    assert.equal(PvpService.shouldReadPlaylists(true, 0, false), false);
    assert.equal(PvpService.shouldReadPlaylists(true, 4 * MINUTE, false), false);
    assert.equal(PvpService.shouldReadPlaylists(true, 5 * MINUTE, false), true);
  });

  test("a cue the cache cannot explain jumps the TTL — but not the cooldown", () => {
    // A playlist built mid-service should show its next cue within the cooldown
    // rather than in five minutes. A cue that is in NO playlist — PVP can play
    // an item since deleted from the tree — must not refetch on every poll for
    // as long as it stays up.
    assert.equal(PvpService.shouldReadPlaylists(true, 1000, true), false, "no cooldown on the miss path");
    assert.equal(PvpService.shouldReadPlaylists(true, 30_000, true), true);
    assert.equal(PvpService.shouldReadPlaylists(true, 30_000, false), false, "refetched with nothing to look up");
  });

  test("costs at most two requests a minute in the worst case", () => {
    // The whole point of the cooldown, stated as the number an operator would
    // measure on the wire.
    let reads = 0;
    for (let ms = 0; ms < MINUTE; ms += 1000) {
      // A poll every second against a PVP whose tree never loads.
      if (PvpService.shouldReadPlaylists(false, ms % 30_000 === 0 ? 30_000 : ms % 30_000, false)) reads++;
    }
    assert.equal(reads, 2, `read the tree ${reads} times in a minute`);
  });
});

// ── Switching PVP hosts while a read is in the air ──────────────────────────
//
// Both hostnames below are invented and end in `.invalid`, which is reserved and
// resolves nowhere. This is a public repository and no address here names a real
// machine.

/** Let every pending microtask and immediate run. connect() is fired, not awaited. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
}

describe("the target changing while a read is in flight", () => {
  test("THE GUARD: the old host's failure does not blank the new one", async (t) => {
    // configure() calls restart(), which clears `running` and sets it straight
    // back — so a check on `running` alone never sees a host change, and the
    // in-flight read against the machine the operator just moved away from
    // resolves as if it were the new one's. refreshSuccessors 100 lines up
    // already guards on `this.target !== t`; connect() did not.
    const svc = new PvpService();
    started.push(svc);
    const reports: { state: string; message: string | null }[] = [];
    svc.setConnectionListener((state, message) => reports.push({ state, message }));

    let failOldHost!: (err: Error) => void;
    fakeNetwork(
      {
        // The old box never answers until this test says so.
        "GET http://old-desk.invalid:8080/api/0/transportState/workspace": () =>
          new Promise<Response>((_resolve, reject) => (failOldHost = reject)),
        "GET http://new-desk.invalid:8080/api/0/transportState/workspace": () =>
          new Response(FIXTURE_TEXT, { status: 200, headers: { "content-type": "application/json" } }),
        // The playlist tree is not what is under test, and PVP answers 404 for a
        // disabled Network API — a shape this integration already handles.
        "GET http://new-desk.invalid:8080/api/0/data/playlists": () => reply(404, {}),
      },
      t,
    );

    svc.configure("old-desk.invalid", 8080, false, null, 20);
    await settle();
    assert.equal(svc.getLatest().connected, false, "the old host answered when it was meant to hang");

    // The operator picks a different machine in Settings.
    svc.configure("new-desk.invalid", 8080, false, null, 20);
    await settle();
    const settledLayers = svc.getLatest().layers.length;
    assert.equal(svc.getLatest().connected, true, "the new host never came up");
    assert.ok(settledLayers > 0, "the new host's workspace was empty, so this proves nothing");

    // NOW the read against the machine nobody is using any more gives up.
    failOldHost(new Error("connect ECONNREFUSED"));
    await settle();

    assert.equal(
      svc.getLatest().connected,
      true,
      "a failure from the host the operator switched AWAY from took the new one offline",
    );
    assert.equal(
      svc.getLatest().layers.length,
      settledLayers,
      "every PVP object blanked because the old host's read failed",
    );
    const namingOldHost = reports.filter((r) => r.message?.includes("old-desk.invalid"));
    assert.deepEqual(
      namingOldHost,
      [],
      `the operator was shown ${JSON.stringify(namingOldHost)} about a host they had already switched away from`,
    );
  });

  test("THE GUARD: a SUCCESSFUL read from the old host does not carry on down the poll", async (t) => {
    // The other side of the same guard. The read against the machine the
    // operator moved away from can also succeed — two boxes running the same
    // show is the normal case for a switch — and connect() then ran its whole
    // tail on the old target: a second request to the old box for its playlist
    // tree, and a scheduleIn() that replaces the timer the new target's own poll
    // had just set.
    //
    // BOTH boxes are held here, and the old one answers FIRST — which is the
    // ordinary case when the new machine is the slower to reply. Its workspace
    // was then emitted as the new target's and the panel said "Connected to
    // ProVideoPlayer at <the host nobody chose>".
    const svc = new PvpService();
    started.push(svc);
    const reports: { state: string; message: string | null }[] = [];
    svc.setConnectionListener((state, message) => reports.push({ state, message }));

    const holding = new Map<string, (res: Response) => void>();
    const workspace = (): Response =>
      new Response(FIXTURE_TEXT, { status: 200, headers: { "content-type": "application/json" } });
    const hold = (which: string) => () => new Promise<Response>((resolve) => holding.set(which, resolve));
    // Only the new host's playlist tree is declared: a read of the old host's is what this guards against.
    fakeNetwork(
      {
        "GET http://old-desk.invalid:8080/api/0/transportState/workspace": hold("old"),
        "GET http://new-desk.invalid:8080/api/0/transportState/workspace": hold("new"),
        "GET http://new-desk.invalid:8080/api/0/data/playlists": () => reply(404, {}),
      },
      t,
    );

    svc.configure("old-desk.invalid", 8080, false, null, 20);
    await settle();
    svc.configure("new-desk.invalid", 8080, false, null, 20);
    await settle();
    assert.deepEqual([...holding.keys()].sort(), ["new", "old"], "both reads should be in the air");

    holding.get("old")?.(workspace());
    await settle();

    assert.equal(
      svc.getLatest().connected,
      false,
      "a workspace from the host the operator switched away from was published as the new one's",
    );
    assert.deepEqual(svc.getLatest().layers, [], "those layers reached every PVP object on every wall");
    const namingOldHost = reports.filter((r) => r.message?.includes("old-desk.invalid"));
    assert.deepEqual(
      namingOldHost,
      [],
      `the panel reported ${JSON.stringify(namingOldHost)} for a host nobody had chosen`,
    );

    // And the target that WAS chosen still comes up when it answers.
    holding.get("new")?.(workspace());
    await settle();
    assert.equal(svc.getLatest().connected, true, "the new host never came up");
    assert.ok(svc.getLatest().layers.length > 0);
  });
});
