// A proxy request that fails answers its status AND leaves a line on /log.
//
// The plan attachment, photo and ProPresenter thumbnail proxies each answered
// 500 or 502 and logged nothing, so the only evidence of a failure was a blank
// widget on a display. Each case drives the real handler with the one thing it
// depends on made to fail, and reads the line from the console.

import assert from "node:assert/strict";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { recordConsole, type ConsoleRecord } from "../fixtures/console-record.js";
import { fakeNetwork } from "../fixtures/fake-network.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const DATA = tempDataDir("proxy-failure-log-");

const { proxyRoutes } = await import("./proxy-routes.js");
const { callRoute } = await import("./route-harness.js");
const { stageController } = await import("../stage-controller.js");
const { propresenterManager } = await import("../propresenter-service.js");
const { __settlePhotoFetchesForTests } = await import("../photo-cache.js");

let said: ConsoleRecord;

beforeEach((t) => {
  said = recordConsole(t);
});

afterEach(async () => {
  await __settlePhotoFetchesForTests();
  mock.restoreAll();
});

const warnings = () => said.text("warn");
const proxyLines = () => warnings().filter((w) => w.startsWith("[proxy] "));

describe("a failed proxy request is logged and keeps its status", () => {
  it("plan attachment: 500, with the cause", async () => {
    mock.method(stageController, "findPlanAttachment", async () => {
      throw new Error("PCO said no\nforged line");
    });
    const r = await callRoute(proxyRoutes, "/api/pco/attachment?match=x");
    assert.equal(r.status, 500);
    assert.deepEqual(proxyLines(), ["[proxy] a plan attachment failed: PCO said no\\nforged line"]);
  });

  it("person photo: 500, with the cause", async (t) => {
    // A photo the cache holds, whose file then cannot be read: a directory sits where it was.
    const AVATAR = "https://avatars.planningcenteronline.com/uploads/person/100000001-1600000000/avatar.2.png";
    fakeNetwork({ "GET https://avatars.planningcenteronline.com/uploads/person/100000001-1600000000/avatar.2.png": () => new Response("bytes", { status: 200, headers: { "content-type": "image/png" } }) }, t);
    const first = await callRoute(proxyRoutes, `/photos?u=${encodeURIComponent(AVATAR)}`);
    assert.equal(first.status, 200);
    const dir = path.join(DATA, "cache", "photos");
    const [file] = await fsp.readdir(dir);
    assert.ok(file, "the photo was not cached, so the failure cannot be set up");
    await fsp.rm(path.join(dir, file));
    await fsp.mkdir(path.join(dir, file));
    // The cache believes it holds the file until it is asked to read it.
    const r = await callRoute(proxyRoutes, `/photos?u=${encodeURIComponent(AVATAR)}`);
    assert.equal(r.status, 500);
    assert.equal(proxyLines().length, 1, `expected one [proxy] line, got ${JSON.stringify(warnings())}`);
    assert.match(proxyLines()[0]!, /^\[proxy\] a person photo failed: /);
  });

  it("ProPresenter thumbnail: 502, with the cause", async () => {
    mock.method(propresenterManager, "getThumbnailTarget", () => ({ host: "127.0.0.1", port: 1, uuid: "u", index: 0, key: "k" }));
    const r = await callRoute(proxyRoutes, "/api/propresenter/thumbnail?i=x");
    assert.equal(r.status, 502);
    assert.equal(proxyLines().length, 1, `expected one [proxy] line, got ${JSON.stringify(warnings())}`);
    assert.match(proxyLines()[0]!, /^\[proxy\] a ProPresenter slide thumbnail failed: /);
  });
});
