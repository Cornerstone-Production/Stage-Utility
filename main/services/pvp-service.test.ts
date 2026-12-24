import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { afterEach, describe, test, type TestContext } from "node:test";
import { captureConsole } from "./fixtures/capture-console.js";

import { addBroadcastListener } from "./broadcaster.js";
import { PvpService } from "./pvp-service.js";
import { parseWorkspace } from "./pvp-parse.js";
import type { PvpLayerDTO, PvpStatusDTO } from "../types/pvp.js";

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

// ── The real command(), against a stubbed transport ─────────────────────────
//
// pvp-actions.test.ts exercises the actions against a DOUBLE for command(). A
// double proves the double. These run the REAL method — the post, the retry
// loop, the predicate and the failure wording — over a fetch that answers the
// way PVP was observed to: 200 with an empty body, whatever it did or did not do.

const realFetch = globalThis.fetch;
/** Every service a test started, so none is left polling after it ends. */
const started: PvpService[] = [];
afterEach(() => {
  while (started.length) started.pop()?.stop();
  globalThis.fetch = realFetch;
});

/** A PVP that answers `posts` with 200/empty and serves `readBody()` on a GET. */
function stubPvp(readBody: () => string): { posts: string[]; gets: number } {
  const log = { posts: [] as string[], gets: 0 };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if ((init?.method ?? "GET") === "POST") {
      log.posts.push(url);
      // Exactly what PVP does: 200, and nothing at all in the body.
      return new Response("", { status: 200 });
    }
    log.gets++;
    return new Response(readBody(), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return log;
}

/**
 * A configured, RUNNING service — the state an action actually runs in.
 *
 * Deliberately not stopped afterwards, even though a stopped one would make the
 * background poll go away: an action refuses to touch PVP unless the integration
 * is switched on, so a stopped service is the wrong fixture for testing what an
 * action does. afterEach stops it instead.
 *
 * configure() starts the poll immediately, and its first fetch would otherwise
 * reach the real network — so a rejecting stub goes in FIRST. A test suite that
 * dials out is a test suite that fails on an aeroplane.
 */
function serviceUnderTest(token: string | null = null): PvpService {
  globalThis.fetch = (async () => {
    throw new Error("no transport stub installed");
  }) as typeof fetch;
  const svc = new PvpService();
  svc.configure("pvp.invalid", 1, false, token, 20);
  started.push(svc);
  return svc;
}

describe("command() proves the write landed", () => {
  test("a write the state confirms succeeds", async () => {
    const svc = serviceUnderTest();
    const log = stubPvp(() => FIXTURE_TEXT);
    const res = await svc.command("/hide/layer/layer-0004", undefined, {
      what: "layer Hidden layer hidden",
      holds: (layers) => layers.find((l) => l.uuid === "layer-0004")?.hidden === true,
    });
    assert.equal(res.ok, true, res.detail);
    assert.equal(res.detail, "layer Hidden layer hidden");
    assert.deepEqual(log.posts, ["http://pvp.invalid:1/api/0/hide/layer/layer-0004"]);
    assert.ok(log.gets >= 1, "the write was never read back");
  });

  test("PVP ANSWERING 200 AND DOING NOTHING IS A FAILURE", async () => {
    // The whole reason this method exists. The stub accepts the POST and serves
    // an unchanged workspace, which is precisely what PVP does for a request it
    // ignored — and what the research's first pass misread as four dead trigger
    // forms.
    const svc = serviceUnderTest();
    stubPvp(() => FIXTURE_TEXT);
    const res = await svc.command("/clear/layer/layer-0001", undefined, {
      what: "layer Graphics cleared",
      holds: (layers) => layers.find((l) => l.uuid === "layer-0001")?.state === "empty",
    });
    assert.equal(res.ok, false);
    assert.match(res.detail, /answered 200 but layer Graphics cleared did not take effect/);
  });

  test("a change that lands LATE is still caught, because the read is retried", async () => {
    // PVP applies a change a beat after the 200. A verifier that read once,
    // immediately, would call this working action a failure — the exact mistake
    // that produced the "four forms are no-ops" finding.
    const svc = serviceUnderTest();
    let reads = 0;
    stubPvp(() => {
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

  test("a POST that PVP rejects is a failure, with PVP's own status in it", async () => {
    const svc = serviceUnderTest();
    globalThis.fetch = (async () => new Response("", { status: 400 })) as typeof fetch;
    const res = await svc.command("/hide/layer/99", undefined, { what: "layer 99 hidden", holds: () => true });
    assert.equal(res.ok, false);
    assert.match(res.detail, /400/);
  });

  test("a write we cannot read back reports THAT, not success", async () => {
    // The write may well have landed. Saying "done" when we cannot see the
    // result is the failure this path exists to prevent.
    const svc = serviceUnderTest();
    let posted = false;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST") {
        posted = true;
        return new Response("", { status: 200 });
      }
      throw new Error("connect ECONNREFUSED");
    }) as typeof fetch;
    const res = await svc.command("/clear/workspace", undefined, { what: "every layer cleared", holds: () => true });
    assert.ok(posted);
    assert.equal(res.ok, false);
    assert.match(res.detail, /could not read the state back to confirm it: .*ECONNREFUSED/);
  });

  test("an unconfigured service fails rather than throwing", async () => {
    const svc = new PvpService();
    const res = await svc.command("/clear/workspace", undefined, { what: "x", holds: () => true });
    assert.equal(res.ok, false);
    assert.match(res.detail, /not connected/);
  });

  test("A SWITCHED-OFF INTEGRATION DOES NOT STILL DRIVE PVP", async () => {
    // Switching the integration off calls stop(), which clears `running` but
    // leaves `target` set — nothing re-runs configure(). A guard on `target`
    // alone would let an armed rule go on clearing layers after the operator had
    // switched PVP off, which is a switch that appears to do something and does
    // not.
    const svc = new PvpService();
    const log = stubPvp(() => FIXTURE_TEXT);
    svc.configure("pvp.invalid", 1, false, null, 20);
    svc.stop();

    const res = await svc.command("/clear/workspace", undefined, { what: "x", holds: () => true });
    assert.equal(res.ok, false);
    assert.match(res.detail, /not connected/);
    await assert.rejects(() => svc.readLayers(), /not connected/);
    assert.deepEqual(log.posts, [], "a POST went out while the integration was switched off");
  });

  test("a verify read that lands after the integration was switched off publishes nothing", async () => {
    const svc = serviceUnderTest();
    const log = stubPvp(() => FIXTURE_TEXT);
    const frames: boolean[] = [];
    let stopped = false;
    addBroadcastListener((channel, payload) => {
      if (channel === "pvp:status" && stopped) frames.push((payload as PvpStatusDTO).connected);
    });

    const pending = svc.command("/clear/workspace", undefined, { what: "x", holds: () => false });
    while (log.posts.length === 0) await new Promise((r) => setImmediate(r));
    svc.stop();
    stopped = true;
    await pending;

    assert.deepEqual(frames.filter(Boolean), [], "a verify read published a connected frame after stop()");
  });

  test("THREE CLEAN READS SHOWING NO CHANGE OUTRANK A FOURTH THAT FAILED", async () => {
    // The two failure messages answer different questions, and this is the
    // direction that hides a failure: if reads 1-3 came back clean and showed
    // nothing had changed, we KNOW the write did not land. Letting the fourth
    // read's timeout overwrite that hands the operator "we could not check",
    // which points them at the network instead of at PVP ignoring the command.
    const svc = serviceUnderTest();
    let reads = 0;
    globalThis.fetch = (async (_i: unknown, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST") return new Response("", { status: 200 });
      reads++;
      if (reads >= 4) throw new Error("connect ETIMEDOUT");
      return new Response(FIXTURE_TEXT, { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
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

  test("A 200 THAT IS NOT A WORKSPACE IS NOT A CONNECTION", async () => {
    // The setup mistake this integration warns about twice: PVP serves its API
    // DOCUMENTATION on a different port, and that port answers 200 with JSON.
    // parseWorkspace returns [] for it, which is indistinguishable from a real
    // empty workspace — so without a shape check, Test connection would report
    // "Connected — 0 layers" for the exact wrong port it exists to catch.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ openapi: "3.0.0", paths: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const probe = await new PvpService().test("pvp.invalid", 1, false, null);
    assert.equal(probe.ok, false, probe.message);
    assert.match(probe.message ?? "", /not a ProVideoPlayer workspace/);
    assert.match(probe.message ?? "", /documentation/);
  });

  test("but a genuinely EMPTY workspace still connects", async () => {
    // `{ data: [] }` is a real answer from a real PVP with nothing loaded, and
    // must not be swept up by the check above.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const probe = await new PvpService().test("pvp.invalid", 1, false, null);
    assert.equal(probe.ok, true, probe.message);
    assert.match(probe.message ?? "", /0 layers/);
  });

  test("a 404 says the port may be the documentation port, not the API port", async () => {
    // A 404 does not distinguish a wrong path from a disabled Network API, and
    // probing the documentation port looks identical to "the API is off". That
    // cost the research an hour; the message says so rather than guessing.
    const svc = serviceUnderTest();
    globalThis.fetch = (async () => new Response("", { status: 404 })) as typeof fetch;
    const res = await svc.command("/clear/workspace", undefined, { what: "x", holds: () => true });
    assert.equal(res.ok, false);
    assert.match(res.detail, /documentation port/);
  });

  test("the API token never appears in a failure message", async () => {
    // It is a secret. It rides in a header and must not come back out through a
    // toast, the Activity log, or a console line.
    const svc = serviceUnderTest("s3cret-token-value");
    globalThis.fetch = (async () => new Response("", { status: 401 })) as typeof fetch;
    const res = await svc.command("/clear/workspace", undefined, { what: "x", holds: () => true });
    const probe = await svc.test("pvp.invalid", 1, false, "s3cret-token-value");
    assert.ok(!res.detail.includes("s3cret-token-value"), res.detail);
    assert.ok(!(probe.message ?? "").includes("s3cret-token-value"), probe.message);
  });

  test("Test connection sends the token the live poll sends", async () => {
    // GUARD. configure() trimmed the saved token and test() sent it raw, so a
    // token pasted with a trailing newline polled fine and failed Test.
    const sent: (string | null)[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("authorization"));
      return new Response(FIXTURE_TEXT, { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const svc = new PvpService();
    started.push(svc);
    svc.configure("pvp.invalid", 1, false, " tok\n", 20);
    await svc.readLayers();
    await svc.test("pvp.invalid", 1, false, " tok\n");
    assert.deepEqual([...new Set(sent)], ["Bearer tok"], "Test and the live poll sent different tokens");
  });
});

describe("readLayers", () => {
  test("hands back exactly the fold the poll uses", async () => {
    const svc = serviceUnderTest();
    stubPvp(() => FIXTURE_TEXT);
    assert.deepEqual(await svc.readLayers(), LAYERS);
  });

  test("an unconfigured service throws rather than returning an empty workspace", async () => {
    // Empty is a real state — "PVP has nothing on screen". Returning it for
    // "we never spoke to PVP" would make an action verify against a fiction.
    await assert.rejects(() => new PvpService().readLayers(), /not connected/);
  });
});

describe("configure() and the image duration default", () => {
  test("a value in range is stamped on every status frame", async () => {
    const svc = new PvpService();
    started.push(svc);
    globalThis.fetch = (async () => new Response(FIXTURE_TEXT, { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    svc.configure("pvp.invalid", 1, false, null, 45);
    await settle();
    assert.equal(svc.getLatest().imageDurationSec, 45);
  });

  test("A VALUE OUTSIDE 1-3600s IS IGNORED, LOGS, AND FALLS BACK TO 20", async (t) => {
    const svc = new PvpService();
    started.push(svc);
    globalThis.fetch = (async () => new Response(FIXTURE_TEXT, { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    const warnings = captureConsole(t, "warn");
    svc.configure("pvp.invalid", 1, false, null, 0);
    await settle();
    assert.equal(svc.getLatest().imageDurationSec, 20);
    assert.ok(
      warnings.some((w) => /\[pvp\] image duration 0 ignored, using 20/.test(w)),
      `expected a log line about the ignored value, got ${JSON.stringify(warnings)}`,
    );
  });

  test("3601s and NaN are ALSO out of range", async () => {
    const svc = new PvpService();
    started.push(svc);
    globalThis.fetch = (async () => new Response(FIXTURE_TEXT, { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    svc.configure("pvp.invalid", 1, false, null, 3601);
    await settle();
    assert.equal(svc.getLatest().imageDurationSec, 20);
  });
});

describe("a host change forgets the old machine's playlists", () => {
  test("the new machine's first frame names no next cue from the old machine's tree", async (t) => {
    captureConsole(t, "warn");
    const playlists = readFileSync(new URL("./fixtures/pvp-playlists.json", import.meta.url), "utf8");
    const svc = new PvpService();
    started.push(svc);
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      const json = { status: 200, headers: { "content-type": "application/json" } };
      if (url.includes("/data/playlists")) {
        return url.includes("old-desk.invalid") ? new Response(playlists, json) : new Response("", { status: 404 });
      }
      return new Response(FIXTURE_TEXT, json);
    }) as typeof fetch;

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
    const lines = captureConsole(t, "warn");
    const pending = new Map<string, (r: Response) => void>();
    globalThis.fetch = ((input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/data/playlists")) {
        return new Promise<Response>((resolve) => pending.set(url.includes("old-desk") ? "old" : "new", resolve));
      }
      return Promise.resolve(new Response(FIXTURE_TEXT, { status: 200, headers: { "content-type": "application/json" } }));
    }) as typeof fetch;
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
      lines.some((l) => l.includes("playlist tree unavailable") && l.includes("HTTP 404")),
      `the new machine's playlist failure was never said:\n${lines.join("\n")}`,
    );
  });

  test("a duplicated layer name is said again for the new machine", (t) => {
    // GUARD. The note of which duplicates were last said outlived a host change,
    // so a new desk with the same duplicated name never said so.
    const lines = captureConsole(t, "warn");
    globalThis.fetch = (async () => {
      throw new Error("no transport stub installed");
    }) as typeof fetch;
    const svc = new PvpService();
    started.push(svc);
    const twice = parseWorkspace(JSON.parse(FIXTURE_TEXT)).slice(0, 2).map((l) => ({ ...l, name: "Lyrics" }));
    const note = (at: number) => (svc as unknown as { emitFresh(l: PvpLayerDTO[], at: number): void }).emitFresh(twice, at);

    svc.configure("old-desk.invalid", 8080, false, null, 20);
    note(Date.now());
    svc.configure("new-desk.invalid", 8080, false, null, 20);
    note(Date.now() + 1);

    assert.equal(
      lines.filter((l) => l.includes('more than one layer is called "Lyrics"')).length,
      2,
      `the new machine's duplicate went unsaid:\n${lines.join("\n")}`,
    );
  });
});

describe("mediaSinceAt — how long a still's current media has been up", () => {
  test("the first read stamps every layer with content, and it survives an unrelated re-read", async () => {
    const svc = serviceUnderTest();
    stubPvp(() => FIXTURE_TEXT);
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

  test("a cue change on the layer resets it; an emptied layer clears it", async () => {
    const svc = serviceUnderTest();
    let body = FIXTURE_TEXT;
    stubPvp(() => body);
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

  test("a fresh (re)connect after an outage starts the map over", async () => {
    // The documented, deliberate choice: a still already up when we reconnect
    // counts its hold from the connection, not from a guess about how long it
    // had already been up while nobody was watching.
    const svc = serviceUnderTest();
    stubPvp(() => FIXTURE_TEXT);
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
    stubPvp(() => FIXTURE_TEXT);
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

describe("a clip whose time stops while PVP reports it playing", () => {
  // Raw PVP output for a clip held 0.04 s from its end: isPlaying true, rate 1,
  // elapsed frozen. Folded in through the real emitFresh, one read every 1.04 s
  // (POLL_MS after the previous read returned), for 60 s.
  const workspace = (elapsed: number, remaining: number, rate = 1): string => JSON.stringify({
    data: [{
      transportState: {
        isPlaying: true, isScrubbing: false, playbackRate: rate, timeElapsed: elapsed, timeRemaining: remaining,
        playingItem: { name: "VIDEO CUE", uuid: "cue-1" },
        playingMedia: { name: "video.mp4", uuid: "m-1" },
        layer: { name: "Graphics", uuid: "L1", isHidden: false, isMuted: false, opacity: 1 },
      },
    }],
  });

  /** Fold `body(i)` in through the real fetchWorkspace and emitFresh once per
   *  read for 60 s; the read indexes that broadcast. A stubbed fetch stands in for PVP. */
  /**
   * Fold `body(i)` in through the real fetchWorkspace and emitFresh once per
   * read for 60 s. `sentAt` is the read indexes that broadcast; `betaSentAt` the
   * ones beta's own rule would have: shouldEmit over the same published
   * snapshots with `held` taken off, which is the only field beta lacks, keeping
   * its own keepalive clock. A stubbed fetch stands in for PVP.
   */
  const drive = async (
    t: TestContext,
    body: (i: number) => string,
  ): Promise<{ sentAt: number[]; betaSentAt: number[]; heldAt: number[] }> => {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T15:30:00.000Z") });
    frames = [];
    const svc = new PvpService();
    started.push(svc);
    const read = svc as unknown as {
      emitFresh(l: PvpLayerDTO[], at: number): void;
      fetchWorkspace(target: object): Promise<PvpLayerDTO[]>;
    };
    const unheld = (s: PvpStatusDTO): PvpStatusDTO => ({ ...s, layers: s.layers.map((l) => ({ ...l, held: false })) });
    const t0 = Date.now();
    const out = { sentAt: [] as number[], betaSentAt: [] as number[], heldAt: [] as number[] };
    let betaPrev = svc.getLatest();
    let betaSentAtMs = 0;
    for (let i = 0; i * 1040 <= 60_000; i++) {
      t.mock.timers.setTime(t0 + i * 1040);
      globalThis.fetch = (async () =>
        new Response(body(i), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
      const layers = await read.fetchWorkspace({ host: "pvp.invalid", port: 1, https: false, token: null });
      const before = frames.length;
      read.emitFresh(layers, Date.now());
      if (frames.length > before) out.sentAt.push(i);
      const next = svc.getLatest();
      if (PvpService.shouldEmit(unheld(betaPrev), unheld(next), betaSentAtMs, Date.now())) {
        out.betaSentAt.push(i);
        betaSentAtMs = Date.now();
      }
      betaPrev = next;
      if (next.layers[0]?.held) out.heldAt.push(i);
    }
    return out;
  };

  /** Read indexes where `held` changed from the read before. */
  const transitions = (heldAt: number[]): number[] =>
    Array.from({ length: 58 }, (_, i) => i).filter((i) => i > 0 && heldAt.includes(i) !== heldAt.includes(i - 1));

  test("THE GUARD: what the server sends is beta's frames plus `held`, and the hold is said once, raw", async (t) => {
    const lines = captureConsole(t, "log");
    const { sentAt } = await drive(t, () => workspace(179.96, 0.04));
    // A frame on every read, re-anchored each time, as beta sends for a clip
    // whose clock has stopped: Companion and every reader see what they saw.
    assert.deepEqual(sentAt, Array.from({ length: 58 }, (_, i) => i));
    for (const f of frames) {
      assert.equal(f.layers[0].playbackRate, 1, "the published rate is PVP's own");
      assert.equal(f.layers[0].anchorElapsedSec, 179.96);
    }
    assert.deepEqual(frames.map((f) => f.layers[0].held).indexOf(true), 5, "held from the first read 5 s after the first");
    assert.ok(frames.slice(5).every((f) => f.layers[0].held));
    assert.deepEqual(lines.filter((l) => l.startsWith("[pvp]")), [
      '[pvp] layer "Graphics": video.mp4 held, its elapsed time the same over 6 reads — PVP reports isPlaying true, ' +
        "playbackRate 1, timeElapsed 179.96, timeRemaining 0.04 (duration 180, their sum); displays hold its countdown there",
    ]);
  });

  test("THE GUARD: the frames are beta's, plus one at a hold or a release beta would not have sent", async (t) => {
    captureConsole(t, "log");
    const cases: Record<string, (i: number) => string> = {
      // Every read already re-anchors on beta: the hold adds nothing.
      lastFrame: () => workspace(179.96, 0.04),
      // Stalled at 20 s from read 10, playing again from read 20.
      stallThenResume: (i) => {
        const e = i < 10 ? 10 + i * 1.04 : i < 20 ? 20 : 20 + (i - 19) * 1.04;
        return workspace(e, 180 - e);
      },
      // Frozen at half speed: under a second of drift a read, so beta sends only keepalives.
      rateHalfFrozen: (i) => (i < 30 ? workspace(50, 130, 0.5) : workspace(50 + (i - 29) * 0.52, 130 - (i - 29) * 0.52, 0.5)),
    };
    /** Was read `i` a keepalive in `list`: at least 15 s after the frame before it? */
    const keepalive = (list: number[], i: number): boolean => {
      const before = list.filter((j) => j < i);
      return before.length > 0 && (i - before[before.length - 1]) * 1040 >= 15_000;
    };
    const got: Record<string, { added: number[]; dropped: number[]; transitions: number[] }> = {};
    for (const [name, body] of Object.entries(cases)) {
      const r = await drive(t, body);
      const added = r.sentAt.filter((i) => !r.betaSentAt.includes(i));
      const dropped = r.betaSentAt.filter((i) => !r.sentAt.includes(i));
      const moves = transitions(r.heldAt);
      for (const i of moves) assert.ok(r.sentAt.includes(i), `${name}: the ${r.heldAt.includes(i) ? "hold" : "release"} at read ${i} was not sent`);
      // Anything else that differs is the keepalive: a frame beta did not send
      // restarts the 15 s count, so later keepalives fall later. Never more often.
      for (const i of added) assert.ok(moves.includes(i) || keepalive(r.sentAt, i), `${name}: read ${i} sent for no reason`);
      for (const i of dropped) assert.ok(keepalive(r.betaSentAt, i), `${name}: beta's frame at read ${i} is missing`);
      got[name] = { added, dropped, transitions: moves };
    }
    assert.deepEqual(got, {
      lastFrame: { added: [], dropped: [], transitions: [5] },
      stallThenResume: { added: [20, 35, 50], dropped: [34, 49], transitions: [15, 20] },
      rateHalfFrozen: { added: [5, 20], dropped: [15], transitions: [5, 30] },
    });
  });

  /** A running service holding a frozen clip, then `after` (an outage and a
   *  reconnect, or a host change), then one more read. The [pvp] lines it wrote. */
  const holdThen = async (t: TestContext, after: (svc: PvpService) => Promise<void>): Promise<{ lines: string[]; heldAfter: boolean }> => {
    const lines = captureConsole(t, "log");
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T15:30:00.000Z") });
    globalThis.fetch = (async (input: string | URL | Request) =>
      String(input).includes("/data/playlists")
        ? new Response("", { status: 404 })
        : new Response(workspace(179.96, 0.04), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    const svc = new PvpService();
    started.push(svc);
    const read = svc as unknown as {
      emitFresh(l: PvpLayerDTO[], at: number): void;
      fetchWorkspace(target: object): Promise<PvpLayerDTO[]>;
    };
    svc.configure("old-desk.invalid", 8080, false, null, 20);
    await settle();
    const t0 = Date.now();
    for (let i = 1; i <= 8; i++) {
      t.mock.timers.setTime(t0 + i * 1040);
      read.emitFresh(await read.fetchWorkspace({ host: "old-desk.invalid", port: 8080, https: false, token: null }), Date.now());
    }
    assert.equal(svc.getLatest().layers[0].held, true, "never held, so this proves nothing");
    t.mock.timers.setTime(t0 + 20_000);
    await after(svc);
    return { lines: lines.filter((l) => l.startsWith("[pvp] layer")), heldAfter: svc.getLatest().layers[0]?.held ?? false };
  };

  test("THE GUARD: after an outage the hold starts over, and nothing says it was let go", async (t) => {
    const r = await holdThen(t, async (svc) => {
      const s = svc as unknown as { goOffline(): void; connect(): Promise<void> };
      s.goOffline();
      await s.connect();
    });
    assert.equal(r.heldAfter, false, "held on the strength of a reading from before the outage");
    assert.equal(r.lines.length, 1, `said ${JSON.stringify(r.lines)}`);
  });

  test("THE GUARD: after a host change the hold starts over, and nothing says it was let go", async (t) => {
    const r = await holdThen(t, async (svc) => {
      // The new machine has not answered yet; a command's verify read lands
      // first, with the same frozen clip on the same layer uuid.
      globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
      svc.configure("new-desk.invalid", 8080, false, null, 20);
      await settle();
      const fold = svc as unknown as { emitFresh(l: PvpLayerDTO[], at: number): void };
      fold.emitFresh(parseWorkspace(JSON.parse(workspace(179.96, 0.04))), Date.now());
    });
    assert.equal(r.heldAfter, false, "held on the strength of the old machine's reading");
    assert.equal(r.lines.length, 1, `said ${JSON.stringify(r.lines)}`);
  });

  test("a held clip that moves again is let go, and says so once", async (t) => {
    const lines = captureConsole(t, "log");
    await drive(t, (i) => (i < 20 ? workspace(100, 80) : workspace(100 + (i - 20) * 1.04, 80 - (i - 20) * 1.04)));
    assert.equal(frames[frames.length - 1].layers[0].held, false);
    const said = lines.filter((l) => l.startsWith("[pvp]"));
    assert.equal(said.length, 2, JSON.stringify(said));
    assert.match(said[0], /^\[pvp\] layer "Graphics": video\.mp4 held, .* timeElapsed 100, timeRemaining 80 \(duration 180, their sum\)/);
    assert.equal(said[1], '[pvp] layer "Graphics" is no longer held');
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
  test("THE GUARD: the old host's failure does not blank the new one", async () => {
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
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      // The old box never answers until this test says so.
      if (url.includes("old-desk.invalid")) {
        return await new Promise<Response>((_resolve, reject) => (failOldHost = reject));
      }
      // The playlist tree is not what is under test, and PVP answers 404 for a
      // disabled Network API — a shape this integration already handles.
      if (url.includes("/data/playlists")) return new Response("", { status: 404 });
      return new Response(FIXTURE_TEXT, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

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

  test("THE GUARD: a SUCCESSFUL read from the old host does not carry on down the poll", async () => {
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
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/data/playlists")) return new Response("", { status: 404 });
      const which = url.includes("old-desk.invalid") ? "old" : "new";
      return await new Promise<Response>((resolve) => holding.set(which, resolve));
    }) as typeof fetch;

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
