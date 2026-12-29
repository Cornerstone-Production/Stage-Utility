import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { manifestUrl, parseManifest } from "./resi-manifest.js";

const mpd = (body: string) => `<?xml version="1.0"?><MPD type="dynamic"><Period id="0">${body}</Period></MPD>`;
const channels = (value: string, scheme = "urn:mpeg:dash:23003:3:audio_channel_configuration:2011") => `<AudioChannelConfiguration schemeIdUri="${scheme}" value="${value}"/>`;

const WIDE = mpd(`
  <AdaptationSet contentType="video" mimeType="video/mp4" frameRate="60000/1001">
    <Representation id="0" codecs="hev1.1.6.L123.B0" width="1920" height="1080" bandwidth="6000000"/>
  </AdaptationSet>
  <AdaptationSet contentType="audio" mimeType="audio/mp4">
    <Representation id="1" codecs="mp4a.40.2" audioSamplingRate="48000" bandwidth="1024000">${channels("8")}</Representation>
  </AdaptationSet>`);

describe("what a manifest says about its stream", () => {
  test("HEVC with 8 channels", () => {
    assert.deepEqual(parseManifest(WIDE), {
      video: { codec: "HEVC", width: 1920, height: 1080, fps: 59.94, kbps: 6000 },
      audio: { codec: "AAC", sampleRate: 48000, channels: 8, kbps: 1024 },
    });
  });

  test("H.264 stereo, written on the adaptation set instead", () => {
    const xml = mpd(`
      <AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2" audioSamplingRate="48000">${channels("2")}<Representation bandwidth="256000"></Representation></AdaptationSet>
      <AdaptationSet mimeType="video/mp4" codecs="avc1.64002a" width="1920" height="1080" frameRate="30"><Representation bandwidth="6000000"/></AdaptationSet>`);
    assert.deepEqual(parseManifest(xml), {
      video: { codec: "H.264", width: 1920, height: 1080, fps: 30, kbps: 6000 },
      audio: { codec: "AAC", sampleRate: 48000, channels: 2, kbps: 256 },
    });
  });

  test("the best of several renditions is the one described", () => {
    const xml = mpd(`
      <AdaptationSet mimeType="video/mp4" codecs="avc1.64002a"><Representation width="1280" height="720" bandwidth="3000000"/><Representation width="1920" height="1080" bandwidth="6000000"/></AdaptationSet>
      <AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2"><Representation bandwidth="128000">${channels("2")}</Representation><Representation bandwidth="512000">${channels("6")}</Representation></AdaptationSet>`);
    const got = parseManifest(xml);
    assert.equal(got?.video?.height, 1080);
    assert.equal(got?.audio?.channels, 6);
  });

  test("a stream whose format changed goes on in a new period, and that is the one described", () => {
    const two = WIDE.replace("</MPD>", `<Period id="1"><AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2">${channels("2")}<Representation bandwidth="256000"/></AdaptationSet></Period><Period id="2"/></MPD>`);
    const got = parseManifest(two);
    assert.equal(got?.audio?.channels, 2);
    assert.equal(got?.video, null);
  });

  test("a layout number that is not a count: 7 is 7.1, eight channels", () => {
    assert.equal(parseManifest(WIDE.replace(channels("8"), channels("7")))?.audio?.channels, 8);
    assert.equal(parseManifest(WIDE.replace(channels("8"), channels("7", "urn:other")))?.audio?.channels, 7);
  });

  test("no audio is none; audio that does not give its channels is unknown", () => {
    assert.deepEqual(parseManifest(mpd(WIDE.slice(WIDE.indexOf("<AdaptationSet"), WIDE.indexOf('<AdaptationSet contentType="audio"'))))?.audio, null);
    assert.equal(parseManifest(WIDE.replace(channels("8"), ""))?.audio?.channels, null);
  });

  test("anything that is not a manifest is null", () => {
    for (const text of ["", "<html></html>", "{}", "<MPD", mpd("")]) assert.equal(parseManifest(text), null, text);
  });

  test("a long unclosed tag is read in one pass", () => {
    const started = performance.now();
    parseManifest(`<MPD>${"<a ".repeat(300_000)}`);
    assert.ok(performance.now() - started < 1000);
  });
});

describe("which addresses are read", () => {
  test("Resi's own, given its https:", () => {
    assert.equal(manifestUrl("//resi.media/bucket/b/s/Manifest.mpd"), "https://resi.media/bucket/b/s/Manifest.mpd");
    assert.equal(manifestUrl("https://resi.media/x.mpd"), "https://resi.media/x.mpd");
  });

  for (const bad of ["http://resi.media/x", "//resi.media.evil.test/x", "//evil.test/resi.media", "//user:@resi.media/x", "//resi.media:8443/x", "//192.168.1.50/x", "file:///x", "/x", "", null, 4]) {
    test(`not ${JSON.stringify(bad)}`, () => assert.equal(manifestUrl(bad), null));
  }
});
