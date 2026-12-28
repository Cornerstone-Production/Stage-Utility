// The real thing: the pinned MediaMTX, the system ffmpeg, an AAC test source,
// and the commands this app generates. A feed's `-listen` path must hand a
// reader H.264 plus Opus, from one ffmpeg that starts on the first reader and
// ends after the last, whatever the path to ffmpeg looks like.
//
// Skipped, with the reason printed, only when a binary is not available: no
// ffmpeg that passes ffmpeg-system.ts's checks (or no ffprobe beside it), or the
// pinned MediaMTX cannot be downloaded. Everything runs on 127.0.0.1 and on
// ports the OS hands out; no encoder, no LAN.

import { strict as assert } from "node:assert";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { promisify } from "node:util";
import { sleep, untilValue } from "../fixtures/within.js";
import { tcpPort, udpPort } from "../fixtures/free-port.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const execFileP = promisify(execFile);

const TMP = tempDataDir("stage-listen-int-");
const { ensureBinary } = await import("./acquire.js");
const { findFfmpeg } = await import("./ffmpeg-system.js");
const { MediaMtxRelay } = await import("./mediamtx-relay.js");
const { relayConfig } = await import("./mediamtx-config.js");
const { relayUsers } = await import("./reconcile-plan.js");
const { planAudio, resolveAudio } = await import("./audio-listen.js");
type RelayFeed = import("./relay.js").RelayFeed;

const ffmpeg = await findFfmpeg();
const ffprobe = ffmpeg.ok ? path.join(path.dirname(ffmpeg.resolvedPath), "ffprobe") : "";
const hasProbe = ffprobe !== "" && (await fs.access(ffprobe).then(() => true, () => false));
const binary = ffmpeg.ok && hasProbe ? await ensureBinary() : null;
const skip =
  !ffmpeg.ok ? `no usable ffmpeg here: ${ffmpeg.reason}`
  : !hasProbe ? "no ffprobe beside ffmpeg"
  : binary && !binary.ok ? `the pinned MediaMTX is not available: ${binary.reason}`
  : false;
if (skip) console.log(`[integration skipped] ${skip}`);

// Every process a test starts, and the last of what each printed, so a relay
// that never came up can say why.
const children: ChildProcess[] = [];
const output = new WeakMap<ChildProcess, string>();
function start(cmd: string, args: string[]): ChildProcess {
  const c = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
  const keep = (chunk: Buffer) => output.set(c, ((output.get(c) ?? "") + chunk.toString()).slice(-1500));
  c.stdout?.on("data", keep);
  c.stderr?.on("data", keep);
  children.push(c);
  return c;
}
/** How a process that should be serving is doing, for a failure message. */
function described(c: ChildProcess): string {
  const state = c.exitCode !== null || c.signalCode !== null ? `exited (${c.exitCode ?? c.signalCode})` : "still running";
  return `${state}; its last output: ${(output.get(c) ?? "").trim() || "(none)"}`;
}
// After EVERY test, whatever it threw and wherever. A live child holds open
// the pipes this file reads, and a file with an open pipe never exits: one
// failure before withRelay's try left MediaMTX and the stand-in encoder
// running, and `npm test` sat at 0% CPU waiting on this file for 19 minutes.
// A hook rather than withRelay's finally: the pass-through case starts its
// stand-in encoder before withRelay, and the try began after MediaMTX was
// already running. The pipes are destroyed too: what MediaMTX runs on demand
// inherits them, and outlives a SIGKILLed MediaMTX until it notices the relay
// is gone.
afterEach(() => {
  for (const c of children.splice(0)) {
    c.kill("SIGKILL");
    c.stdout?.destroy();
    c.stderr?.destroy();
  }
});

/** What ffprobe sees reading `url` over TCP: its streams and the seconds until the first packet. */
async function probe(url: string): Promise<{ streams: { codec_name: string; codec_type: string; channels?: number }[]; seconds: number }> {
  const t0 = performance.now();
  const { stdout } = await execFileP(
    ffprobe,
    ["-v", "error", "-rtsp_transport", "tcp", "-probesize", "65536", "-analyzeduration", "500000", "-read_intervals", "%+#1",
      "-show_entries", "stream=codec_name,codec_type,channels:packet=codec_type", "-of", "json", url],
    { timeout: 30_000 },
  );
  const seconds = (performance.now() - t0) / 1000;
  return { streams: (JSON.parse(stdout) as { streams: never[] }).streams, seconds };
}

/** ffmpeg processes publishing a -listen path of this relay. */
async function converters(rtspPort: number): Promise<number> {
  const { stdout } = await execFileP("ps", ["-axo", "command="]);
  return stdout.split("\n").filter((l) => l.includes(`rtsp://127.0.0.1:${rtspPort}/cam-listen`) && l.includes("-f rtsp") && !l.includes("ffprobe")).length;
}

/** MediaMTX started on ports of its own, and answering. */
async function startRelay(feeds: RelayFeed[]): Promise<{ relay: InstanceType<typeof MediaMtxRelay>; rtsp: number }> {
  assert.ok(binary?.ok);
  const apiPass = "apipass".padEnd(20, "x");
  // Another process can take a port between free-port.ts closing it and MediaMTX
  // binding it, and MediaMTX then exits: started again on fresh ports. Any other
  // early exit is a real failure.
  for (let attempt = 1; ; attempt++) {
    // RTMP, SRT and WebRTC's UDP are the ones mediamtx-config.ts binds on every address.
    const [api, rtsp, hls, webrtcHttp, rtmp, srt, webrtcUdp] = await Promise.all([
      tcpPort(), tcpPort(), tcpPort(), tcpPort(), tcpPort("0.0.0.0"), udpPort("0.0.0.0"), udpPort("0.0.0.0"),
    ]);
    const ports = { api, rtsp, rtmp, hls, webrtcHttp, webrtcUdp, srt };
    const configPath = path.join(TMP, `mediamtx-${api}.yml`);
    await fs.writeFile(configPath, JSON.stringify(relayConfig({ ports, lanIp: "127.0.0.1", users: relayUsers(feeds, apiPass), rtsp: true })));
    const mediamtx = start(binary.path, [configPath]);
    // "close", not the exit: by then everything it printed has been read.
    let ended = false;
    mediamtx.once("close", () => (ended = true));
    const relay = new MediaMtxRelay(api, apiPass);
    await untilValue(
      async () => {
        if (ended) return true;
        await relay.status();
        return true;
      },
      () => `the relay's API, MediaMTX ${described(mediamtx)}`,
      15_000,
      150,
    );
    if (!ended) return { relay, rtsp };
    if (attempt === 5 || !output.get(mediamtx)?.includes("address already in use")) {
      throw new Error(`MediaMTX ended before it answered (attempt ${attempt}): ${described(mediamtx)}`);
    }
  }
}

/** A relay with one push feed "cam" fed by a real AAC + H.264 test source. */
async function withRelay(
  run: (ctx: { rtsp: number; relay: InstanceType<typeof MediaMtxRelay>; reconcile: (feed: Partial<RelayFeed>) => Promise<void> }) => Promise<void>,
  ffmpegPath: string,
  settings: { audioSourceUrl?: string },
): Promise<void> {
  const password = "integrationpass".padEnd(19, "1");
  const { relay, rtsp } = await startRelay([{ id: "cam", kind: "push", password }]);
  const reconcile = async (feed: Partial<RelayFeed>) => relay.reconcile([{ id: "cam", kind: "push", password, ...feed } as RelayFeed]);
  await reconcile({});
  start(ffmpeg.ok ? ffmpeg.resolvedPath : "", [
    "-hide_banner", "-loglevel", "error", "-re",
    "-f", "lavfi", "-i", "testsrc=size=640x360:rate=25", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-bf", "0", "-g", "50", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ac", "2", "-b:a", "128k", "-f", "rtsp", "-rtsp_transport", "tcp", `rtsp://video:${password}@127.0.0.1:${rtsp}/cam`,
  ]);
  // What the app does on learning the codec: read it from the relay's own track list.
  const audio = await untilValue(async () => (await relay.status()).find((p) => p.name === "cam" && p.ready)?.audio, "the source's audio track", 20_000, 150);
  assert.equal(audio, "MPEG-4 Audio", "the relay did not report the test source's AAC");
  const resolved = resolveAudio(
    planAudio({ conversion: "auto", audio, sourceUrl: settings.audioSourceUrl }, "cam"),
    "cam",
    { ok: true, ffmpegPath, rtspPort: rtsp },
  );
  assert.ok(resolved.listenCommand, JSON.stringify(resolved));
  await reconcile({ listenCommand: resolved.listenCommand });
  await run({ rtsp, relay, reconcile });
}

test("AAC in, Opus out: one ffmpeg per feed shared by two readers, started by the first and ended after the last, through a path with a space in it", { skip, timeout: 120_000 }, async () => {
  assert.ok(ffmpeg.ok);
  // MediaMTX splits the command with shell quoting; a path with a space is the case that proves the quoting.
  const dir = path.join(TMP, "dir with space");
  await fs.mkdir(dir);
  const wrapper = path.join(dir, "ffmpeg");
  await fs.writeFile(wrapper, `#!/bin/sh\nexec '${ffmpeg.resolvedPath}' "$@"\n`, { mode: 0o755 });
  await withRelay(async ({ rtsp }) => {
    assert.equal(await converters(rtsp), 0, "a converter ran with nobody listening");
    const url = `rtsp://127.0.0.1:${rtsp}/cam-listen`;
    const first = await probe(url);
    console.log(`[integration] -listen first packet after ${first.seconds.toFixed(2)} s (cold start)`);
    assert.deepEqual(first.streams.map((s) => s.codec_name).sort(), ["h264", "opus"]);
    assert.equal(first.streams.find((s) => s.codec_type === "audio")?.channels, 2);

    // Two readers at once share the one process.
    const holder = start(ffprobe, ["-v", "error", "-rtsp_transport", "tcp", "-show_entries", "stream=codec_name", "-read_intervals", "%+20", "-show_entries", "packet=pts", url]);
    await sleep(500);
    const second = await probe(url);
    assert.deepEqual(second.streams.map((s) => s.codec_name).sort(), ["h264", "opus"]);
    assert.equal(await converters(rtsp), 1, "two readers must share exactly one ffmpeg");
    holder.kill("SIGKILL");

    // Ended after the last reader (10 s grace).
    await untilValue(async () => (await converters(rtsp)) === 0, "the converter to stop after the last reader left", 25_000, 150);
  }, wrapper, {});
});

test("an audio source address is passed through with -c copy: H.264 and Opus out of an HTTP MPEG-TS stream", { skip, timeout: 120_000 }, async () => {
  assert.ok(ffmpeg.ok);
  const httpPort = await tcpPort();
  const url = `http://127.0.0.1:${httpPort}/0.ts`;
  // A stand-in for an encoder's HTTP output: MPEG-TS with H.264 and Opus 48 kHz stereo.
  start(ffmpeg.resolvedPath, [
    "-hide_banner", "-loglevel", "error", "-re",
    "-f", "lavfi", "-i", "testsrc=size=320x180:rate=25", "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000",
    "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-bf", "0", "-g", "25", "-pix_fmt", "yuv420p",
    "-c:a", "libopus", "-ac", "2", "-f", "mpegts", "-listen", "1", url,
  ]);
  await sleep(500);
  await withRelay(async ({ rtsp }) => {
    const r = await probe(`rtsp://127.0.0.1:${rtsp}/cam-listen`);
    console.log(`[integration] pass-through first packet after ${r.seconds.toFixed(2)} s (cold start)`);
    assert.deepEqual(r.streams.map((s) => s.codec_name).sort(), ["h264", "opus"]);
  }, ffmpeg.resolvedPath, { audioSourceUrl: url });
});

test("the protocol whitelist on the pass-through input refuses a file: address even if one reached it", { skip, timeout: 30_000 }, async () => {
  assert.ok(ffmpeg.ok);
  const { PASS_THROUGH_PROTOCOLS } = await import("./audio-listen.js");
  const hosts = path.join(TMP, "secret.txt");
  await fs.writeFile(hosts, "not media");
  const run = (whitelist: string) =>
    execFileP(ffmpeg.resolvedPath, ["-hide_banner", "-loglevel", "debug", "-protocol_whitelist", whitelist, "-i", `file:${hosts}`, "-f", "null", "-"], { timeout: 10_000 }).then(
      () => "",
      (e: { stderr?: string }) => e.stderr ?? "",
    );
  assert.match(await run(PASS_THROUGH_PROTOCOLS), /Protocol .file. not on whitelist/);
  // Without the whitelist ffmpeg opens it and fails on the content instead, which is the difference that matters.
  assert.doesNotMatch(await run("file,http,https,tls,tcp"), /not on whitelist/);
});
