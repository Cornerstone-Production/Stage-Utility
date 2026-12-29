// A selection's export while the encryption key does not decrypt secrets.bin: a pull feed's
// stored password reads as none, so the file would not say it needs one. Its own process:
// the key is read once.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import { recordConsole } from "./fixtures/console-record.js";
import { outputRouteHarness } from "./fixtures/output-routes.js";
import type { VideoFeed } from "../types/video.js";
import type { ViewBundle } from "../types/view-bundle.js";
import type { View } from "../types/views.js";

const { viewRoutes, callRoute } = await outputRouteHarness("stage-export-wrong-key-");
const DIR = process.env.STAGE_UTILITY_DATA!;
// Not what this key would have written, whatever it once was.
await fs.writeFile(path.join(DIR, "secrets.bin"), crypto.randomBytes(100));
await fs.writeFile(path.join(DIR, "encryption.key"), crypto.randomBytes(32), { mode: 0o600 });
delete process.env.STAGE_UTILITY_KEY;
delete process.env.STAGE_UTILITY_KEY_FILE;

const { viewsStore } = await import("./views-store.js");
const { videoFeedsStore } = await import("./video/feed-store.js");
const { DEFAULT_VIDEO_PORTS } = await import("../types/video.js");

const plays = (id: string, feedId: string) => ({
  id, name: id, kind: "custom", createdAt: 0,
  layout: { version: 1, canvas: { width: 1, height: 1 }, objects: [{ id: `w-${id}`, x: 0, y: 0, w: 1, h: 1, z: 0, style: {}, config: { type: "video", feedId } }] },
}) as unknown as View;
const cam: VideoFeed = { id: "cam", name: "Cam", source: { kind: "pull", url: "rtsp://192.0.2.21/a", username: "viewer" } };
const encoder: VideoFeed = { id: "encoder", name: "Encoder", source: { kind: "push", protocol: "srt" } };
await viewsStore.save([plays("pulls", "cam"), plays("pushes", "encoder")]);
await videoFeedsStore.save({ feeds: [cam, encoder], ports: DEFAULT_VIDEO_PORTS });

test("a selection that plays a pull feed is refused with the reason, and logged", async (t) => {
  const said = recordConsole(t);
  await assert.rejects(callRoute(viewRoutes, "/api/outputs/export?views=pushes,pulls"), (err: Error & { status?: number }) => {
    assert.match(err.message, /which video feeds have a password cannot be read.*the encryption key does not decrypt secrets\.bin/);
    assert.equal(err.status, 503);
    return true;
  });
  assert.equal(said.matching("[view-export] refused: which video feeds have a password cannot be read:").length, 1);
});

test("one that plays none still exports", async (t) => {
  recordConsole(t);
  const r = await callRoute(viewRoutes, "/api/outputs/export?views=pushes");
  assert.equal(r.status, 200, r.body);
  assert.deepEqual((r.json as ViewBundle).feeds, [encoder]);
});
