import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-video-feeds-");
const { videoFeedsStore, loadFeedsFile } = await import("./feed-store.js");

test("a file with no ports gets every default port", async () => {
  await fs.writeFile(path.join(TMP, "video-feeds.json"), JSON.stringify({ feeds: [] }));
  await videoFeedsStore.reload();
  const file = await loadFeedsFile();
  assert.deepEqual(file.ports, { rtmp: 1935, srt: 8890, webrtcUdp: 8189, webrtcHttp: 8889, hls: 8888, api: 9997, rtsp: 8554 });
});

test("a partial ports object keeps what it has", async () => {
  await fs.writeFile(path.join(TMP, "video-feeds.json"), JSON.stringify({ feeds: [], ports: { rtmp: 1936 } }));
  await videoFeedsStore.reload();
  assert.equal((await loadFeedsFile()).ports.rtmp, 1936);
  assert.equal((await loadFeedsFile()).ports.srt, 8890);
});

test("a restore keeps a feed's audio fields as a save would store them", async () => {
  const { restoreCheckFor } = await import("../stores.js");
  const check = restoreCheckFor("video-feeds.json");
  assert.ok(check);
  const feed = (extra: Record<string, unknown>) => ({
    feeds: [{ id: "cam", name: "Cam", source: { kind: "pull", url: "rtsp://192.0.2.5/live" }, ...extra }],
  });
  const result = await check(feed({ audioConversion: "auto", audioSourceUrl: " http://192.0.2.5/0.ts " }));
  assert.ok(result.ok);
  const [stored] = (result.value as { feeds: Record<string, unknown>[] }).feeds;
  assert.equal(stored.audioSourceUrl, "http://192.0.2.5/0.ts", "the address is stored trimmed, as a save stores it");
  assert.equal("audioConversion" in stored, false, "the default conversion is left out");
});

test("a stored Resi stream with no usable device is kept aside, and a good one is not", async () => {
  const feed = (id: string, source: object) => ({ id, name: id, source: { kind: "resi", ...source } });
  await fs.writeFile(path.join(TMP, "video-feeds.json"), JSON.stringify({ feeds: [feed("none", {}), feed("screen", { device: "screen", id: "x" }), feed("good", { device: "decoder", id: "ven-juniper" })] }));
  await videoFeedsStore.reload();
  assert.deepEqual((await loadFeedsFile()).feeds.map((f) => f.id), ["good"]);
});
