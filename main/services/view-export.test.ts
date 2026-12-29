import assert from "node:assert/strict";
import { describe, test, beforeEach } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

// A real data directory, never the operator's. STAGE_UTILITY_DATA is set before
// any store module is imported, because DataStore resolves its path once.
tempDataDir("su-export-");

const { viewsStore } = await import("./views-store.js");
const { buildSelectionBundle, buildViewBundle } = await import("./view-export.js");
const { messagingStore } = await import("./messaging-store.js");
const { stageController } = await import("./stage-controller.js");

const custom = (id: string, objects: unknown[]) => ({
  id, name: id, kind: "custom", createdAt: 0,
  layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects },
});

beforeEach(async () => {
  await viewsStore.save([
    custom("view-1", [{
      id: "o1", x: 0, y: 0, w: 1, h: 1, z: 0, style: {},
      config: { type: "view-embed", viewId: "view-2" },
    }]),
    custom("view-2", []),
    custom("view-3", []),
  ] as never);
});

describe("building a view bundle", () => {
  test("an image the layout points at but that is gone is NAMED, not dropped", async () => {
    // An export is a plain download with no report of its own, so if the bundle
    // does not carry the fact, nobody ever learns the picture did not travel.
    await viewsStore.save([{
      ...custom("view-1", [{
        id: "img", x: 0, y: 0, w: 1, h: 1, z: 0, style: {},
        config: { type: "image", src: "/layout-images/deadbeefdeadbeef.png" },
      }]),
    }] as never);
    const b = await buildViewBundle("view-1");
    assert.deepEqual(Object.keys(b.images), []);
    assert.deepEqual(b.missingImages, ["layout-images/deadbeefdeadbeef.png"]);
  });


  test("carries the chosen view and what it embeds, and nothing else", async () => {
    const b = await buildViewBundle("view-1");
    assert.deepEqual(b.views.map((v) => v.id), ["view-1", "view-2"]);
  });

  test("is stamped so an import can refuse the wrong file", async () => {
    const b = await buildViewBundle("view-1");
    assert.equal(b.kind, "stage-utility-view");
    assert.equal(b.version, 1);
    assert.ok(b.createdAt, "no createdAt");
  });

  test("an unknown view id is an error, not an empty bundle", async () => {
    // An empty bundle downloads happily and fails silently at the other end.
    await assert.rejects(() => buildViewBundle("view-nope"), /view-nope/);
  });

  test("carries no secrets", async () => {
    // Passwords live in secretsStore and nothing here reads it. This asserts the
    // property rather than the implementation, so it still holds if the bundle
    // grows a field later.
    const b = await buildViewBundle("view-1");
    const text = JSON.stringify(b).toLowerCase();
    for (const word of ["password", "secret", "apikey"]) {
      assert.ok(!text.includes(word), `bundle mentions "${word}"`);
    }
  });
});

describe("exporting a mix of screens and views", () => {
  /** Put these screens on the controller, which is where an export reads them. */
  const screens = (outputs: Record<string, unknown>[]) => {
    const ctl = stageController as unknown as { state: Record<string, unknown> };
    ctl.state = { ...ctl.state, outputs };
  };

  test("two screens on one view carry it once, and a ticked view with no screen travels", async () => {
    screens([{ id: "display-1", name: "Left", viewId: "view-1" }, { id: "display-2", name: "Right", viewId: "view-1", blackout: true, videoMode: "1080p50" }]);
    const b = await buildSelectionBundle(["display-1", "display-2"], ["view-3"]);
    assert.equal(b.kind, "stage-utility-screens");
    assert.deepEqual(b.screens, [{ id: "display-1", name: "Left", viewId: "view-1" }, { id: "display-2", name: "Right", viewId: "view-1" }]);
    assert.deepEqual(b.roots, ["view-1", "view-3"]);
    assert.deepEqual(b.views.map((v) => v.id), ["view-1", "view-3", "view-2"]);
  });

  test("with no screens it is a view file with roots, which an older release reads", async () => {
    const b = await buildSelectionBundle([], ["view-3", "view-1", "view-3"]);
    assert.equal(b.kind, "stage-utility-view");
    assert.equal(b.screens, undefined);
    assert.deepEqual(b.roots, ["view-3", "view-1"]);
    assert.deepEqual(b.views.map((v) => v.id), ["view-3", "view-1", "view-2"]);
  });

  test("a screen's groups go by name, and one showing a view that is gone shows nothing", async () => {
    const { config } = await messagingStore.replace({ version: messagingStore.get().version, groups: [{ name: "Front of house" }], quickMessages: [], quickReplies: [] });
    screens([{ id: "display-1", name: "Left", viewId: "view-gone", groups: [config.groups[0]!.id] }]);
    const b = await buildSelectionBundle(["display-1"], []);
    assert.deepEqual(b.screens, [{ id: "display-1", name: "Left", viewId: null, groups: ["Front of house"] }]);
    assert.deepEqual(b.views, []);
  });

  test("the feeds its views play go with it, saying which have a password and never what it is", async () => {
    const { videoFeedsStore } = await import("./video/feed-store.js");
    const { feedSecretSlot } = await import("./video/feed-id.js");
    const { secretsStore } = await import("./secrets.js");
    const { DEFAULT_VIDEO_PORTS } = await import("../types/video.js");
    const PASSWORD = "sesame-open-1";
    // The addresses hold it too, as a hand-edited file could: a save refuses the first and the last.
    await videoFeedsStore.save({
      feeds: [
        { id: "program", name: "Program", source: { kind: "pull", url: `rtsp://viewer:${PASSWORD}@192.0.2.21/a`, username: "viewer", substreamUrl: `rtsp://192.0.2.21/b?password=${PASSWORD}` }, audioSourceUrl: `http://192.0.2.21/audio?token=${PASSWORD}` },
        { id: "keys", name: "Keys", source: { kind: "pull", url: "rtsp://192.0.2.22/a", username: "viewer" } },
        { id: "encoder", name: "Encoder", source: { kind: "push", protocol: "srt" } },
        { id: "unused", name: "Unused", source: { kind: "push", protocol: "srt" } },
      ],
      ports: DEFAULT_VIDEO_PORTS,
    });
    for (const id of ["program", "keys", "encoder"]) await secretsStore.setSecrets(feedSecretSlot(id), { password: PASSWORD });
    const plays = (feedId: string) => ({ id: `w-${feedId}`, x: 0, y: 0, w: 1, h: 1, z: 0, style: {}, config: { type: "video", feedId } });
    await viewsStore.save([custom("view-1", [plays("program"), plays("keys"), plays("encoder"), plays("gone")])] as never);
    const b = await buildSelectionBundle([], ["view-1"]);
    assert.ok(!JSON.stringify(b).includes(PASSWORD), "the file holds the password");
    assert.deepEqual(b.feeds, [
      { id: "program", name: "Program", source: { kind: "pull", url: "rtsp://192.0.2.21/a", username: "viewer", substreamUrl: "rtsp://192.0.2.21/b" }, audioSourceUrl: "http://192.0.2.21/audio", needsPassword: true },
      { id: "keys", name: "Keys", source: { kind: "pull", url: "rtsp://192.0.2.22/a", username: "viewer" }, needsPassword: true },
      { id: "encoder", name: "Encoder", source: { kind: "push", protocol: "srt" } },
    ]);
    // The editor's own export has nowhere to say it holds addresses, so it holds none.
    assert.equal((await buildViewBundle("view-1")).feeds, undefined);
  });
});
