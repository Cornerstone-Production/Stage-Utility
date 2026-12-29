import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { feedAddress, planBundleFeeds, toBundleFeed } from "./bundle-feeds.js";
import type { BundleFeed } from "../../types/view-bundle.js";
import type { VideoFeed, VideoSource } from "../../types/video.js";

const pull = (id: string, name: string, url: string): VideoFeed => ({ id, name, source: { kind: "pull", url, username: "" } });
const push = (id: string, protocol: "srt" | "rtmp"): VideoFeed => ({ id, name: id, source: { kind: "push", protocol } });
const A = "rtsp://192.0.2.21/a";
const B = "rtsp://192.0.2.22/b";
const LONG = `${"c".repeat(39)}1`;

describe("what an import does with each of a file's feeds", () => {
  // On and off are the review's switch; each row is what it says about the file's feeds in turn.
  const cases: { what: string; file: BundleFeed[]; here: VideoFeed[]; on: object[]; off: object[] }[] = [
    {
      what: "here at the same address under the same id",
      file: [pull("program", "Program", A)], here: [pull("program", "Main", A)],
      on: [{ from: "program", to: "program", outcome: "same" }],
      off: [{ from: "program", to: "program", outcome: "same" }],
    },
    {
      what: "here at the same address under another id",
      file: [pull("program", "Program", A)], here: [pull("main", "Main", A)],
      on: [{ from: "program", to: "main", outcome: "same" }],
      off: [{ from: "program", to: "main", outcome: "same" }],
    },
    {
      what: "a different feed of the same id and name here",
      file: [pull("program", "Program", A)], here: [pull("program", "Program", B)],
      on: [{ from: "program", to: "program-2", outcome: "add", as: "Program (imported)" }],
      off: [{ from: "program", to: "program", outcome: "here" }],
    },
    {
      what: "nothing like it here",
      file: [pull("program", "Program", A)], here: [pull("wide", "Wide", B)],
      on: [{ from: "program", to: "program", outcome: "add" }],
      off: [{ from: "program", to: null, outcome: "needs" }],
    },
    {
      what: "a push feed of the same id and protocol here",
      file: [push("encoder", "srt")], here: [push("encoder", "srt")],
      on: [{ from: "encoder", to: "encoder", outcome: "same" }],
      off: [{ from: "encoder", to: "encoder", outcome: "same" }],
    },
    {
      what: "a push feed of the same id and another protocol here",
      file: [push("encoder", "srt")], here: [push("encoder", "rtmp")],
      on: [{ from: "encoder", to: "encoder-2", outcome: "add", as: "encoder (imported)" }],
      off: [{ from: "encoder", to: "encoder", outcome: "here" }],
    },
    {
      what: "two of the file's feeds at one address",
      file: [pull("one", "One", A), pull("two", "Two", A)], here: [],
      on: [{ from: "one", to: "one", outcome: "add" }, { from: "two", to: "one", outcome: "same" }],
      off: [{ from: "one", to: null, outcome: "needs" }, { from: "two", to: null, outcome: "needs" }],
    },
    {
      what: "only the name taken here",
      file: [pull("program", "Program", A)], here: [pull("main", "Program", B)],
      on: [{ from: "program", to: "program", outcome: "add", as: "Program (imported)" }],
      off: [{ from: "program", to: null, outcome: "needs" }],
    },
    {
      what: "an id as long as an id may be, taken",
      file: [pull(LONG, "Long", A)], here: [pull(LONG, "Other", B), pull("c".repeat(36), "Cut", "rtsp://192.0.2.23/c")],
      on: [{ from: LONG, to: `${"c".repeat(36)}-2`, outcome: "add" }],
      off: [{ from: LONG, to: LONG, outcome: "here" }],
    },
    {
      what: "a made id that a later feed in the file has",
      file: [pull("cam", "Cam", A), pull("cam-2", "Cam 2", "rtsp://192.0.2.23/c")], here: [pull("cam", "Old", B)],
      on: [{ from: "cam", to: "cam-3", outcome: "add" }, { from: "cam-2", to: "cam-2", outcome: "add" }],
      off: [{ from: "cam", to: "cam", outcome: "here" }, { from: "cam-2", to: null, outcome: "needs" }],
    },
    {
      what: "two feeds here at the file's address, one of them its own id",
      file: [pull("cam", "Cam", A)], here: [pull("other", "Other", A), pull("cam", "Cam", A)],
      on: [{ from: "cam", to: "cam", outcome: "same" }],
      off: [{ from: "cam", to: "cam", outcome: "same" }],
    },
    {
      what: "the feed it was exported from, whose address has a login the file left out",
      file: [pull("cam", "Cam", "http://192.0.2.21/live")], here: [pull("cam", "Cam", "http://192.0.2.21/live?password=sesame-1")],
      on: [{ from: "cam", to: "cam", outcome: "same" }],
      off: [{ from: "cam", to: "cam", outcome: "same" }],
    },
  ];
  for (const { what, file, here, on, off } of cases) {
    test(what, () => {
      assert.deepEqual(planBundleFeeds(file, here, true), on, "switch on");
      assert.deepEqual(planBundleFeeds(file, here, false), off, "switch off");
    });
  }

  test("a feed this server cannot add says why, and its widgets play the one here of the same id, or need one", () => {
    const login = "rtsp://viewer:sesame-1@192.0.2.21/a";
    const substream = pull("small", "Small", A);
    (substream.source as { substreamUrl?: string }).substreamUrl = "rtsp://viewer:sesame-1@192.0.2.21/b";
    const unknown = { id: "later", name: "Later", source: { kind: "ndi", name: "X" } as unknown as VideoSource };
    const plan = planBundleFeeds([pull("main", "Main", login), substream, unknown], [pull("main", "Main", B)], true);
    assert.deepEqual(plan.map((p) => [p.to, p.outcome]), [["main", "here"], [null, "needs"], [null, "needs"]]);
    assert.match(plan[0]!.problem!, /not the address/);
    assert.match(plan[1]!.problem!, /not the 720p address/);
    assert.match(plan[2]!.problem!, /does not offer ndi/);
  });

  test("the address of each kind of source", () => {
    assert.equal(feedAddress({ kind: "pull", url: A, username: "" }), A);
    assert.equal(feedAddress({ kind: "external", url: "https://video.example/live.m3u8" }), "https://video.example/live.m3u8");
    assert.equal(feedAddress({ kind: "embed", player: "youtube-video", ref: "abcdefghijk" }), "youtube-video:abcdefghijk");
    assert.equal(feedAddress({ kind: "push", protocol: "srt" }), null);
  });
});

describe("a feed as a file of views holds it", () => {
  test("goes as it is, saying only that a pull feed has a password", () => {
    const feed: BundleFeed = {
      id: "cam", name: "Cam", audioConversion: "off", audioSourceUrl: "http://192.0.2.21/audio",
      source: { kind: "pull", url: "http://192.0.2.21/@live/a?channel=1", username: "viewer", substreamUrl: "http://192.0.2.21/b" },
    };
    assert.deepEqual(toBundleFeed(feed, false), feed);
    assert.deepEqual(toBundleFeed(feed, true), { ...feed, needsPassword: true });
    assert.deepEqual(toBundleFeed(push("encoder", "srt"), true), push("encoder", "srt"));
  });

  const logins: [string, string, string][] = [
    ["a user and password", "rtsp://viewer:sesame-1@192.0.2.21/a", "rtsp://192.0.2.21/a"],
    ["a password parameter", "http://192.0.2.21/a?channel=1&password=sesame-1", "http://192.0.2.21/a?channel=1"],
    ["an SRT passphrase", "srt://192.0.2.21:9000?passphrase=sesame-1&latency=80", "srt://192.0.2.21:9000?latency=80"],
    ["an SRT streamid's password", "srt://192.0.2.21:9000?streamid=read:cam:viewer:sesame-1", "srt://192.0.2.21:9000?streamid=read%3Acam"],
  ];
  for (const [what, address, without] of logins) {
    test(`${what} is taken out of the main, 720p, audio and external addresses alike`, () => {
      const other = without.replace(/\/a|:9000/, (m) => (m === "/a" ? "/b" : ":9001"));
      const small = address.replace(/\/a|:9000/, (m) => (m === "/a" ? "/b" : ":9001"));
      const out = toBundleFeed({ id: "cam", name: "Cam", audioSourceUrl: address, source: { kind: "pull", url: address, username: "", substreamUrl: small } }, false);
      assert.deepEqual(out, { id: "cam", name: "Cam", audioSourceUrl: without, source: { kind: "pull", url: without, username: "", substreamUrl: other }, needsPassword: true });
      assert.deepEqual(toBundleFeed({ id: "x", name: "X", source: { kind: "external", url: address } }, false).source, { kind: "external", url: without });
    });
  }

  test("a 720p address that differed only by its login is left out, or the import would refuse the feed", () => {
    const out = toBundleFeed({ id: "cam", name: "Cam", source: { kind: "pull", url: `${A}?token=one`, username: "", substreamUrl: `${A}?token=two` } }, false);
    assert.deepEqual(out.source, { kind: "pull", url: A, username: "" });
  });
});
