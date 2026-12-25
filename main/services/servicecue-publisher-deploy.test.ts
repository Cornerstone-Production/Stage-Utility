// What the publisher tells the thing that keeps the page itself up to date: which build the page
// serves each time it reads the page's status, and when it stops looking. The decisions that follow
// are servicecue-deployer.test.ts's; here it is a recording hook.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { viewerBuildTag } from "../types/servicecue-publish.js";
import type { DeployHook } from "./servicecue-deployer.js";
import { recordConsole } from "./fixtures/console-record.js";
import { harness, installPublisherHooks, sleep } from "./fixtures/publisher-harness.js";
import { PAGE_STATUS, waitFor } from "./fixtures/publish-receiver.js";

installPublisherHooks();

function recorder(): DeployHook & { calls: (string | null)[]; stops: number; deployed(): void } {
  const listeners: (() => void)[] = [];
  const r = {
    calls: [] as (string | null)[],
    stops: 0,
    consider(build: string | null) {
      r.calls.push(build);
    },
    stop() {
      r.stops += 1;
    },
    onDeployed(listener: () => void) {
      listeners.push(listener);
    },
    /** What the deployer does after a deploy that went through. */
    deployed() {
      for (const l of listeners) l();
    },
  };
  return r;
}

const OLD_BUILD = "0123456789ab";
/** A Worker of another release: a status at protocol 2 on this server's path, the page's document beside it. */
const protocol2 = (req: { method: string; path: string }) =>
  req.path.startsWith("/_publish/v1/status") ? { status: 200, body: JSON.stringify({ ...PAGE_STATUS, protocol: 2, build: OLD_BUILD }) } : req.method === "GET" ? { status: 200, body: "" } : { status: 204 };

describe("the publisher and the deployer", () => {
  it("hands over the page's build on the first status read of a run, and again at each later one", async (t) => {
    recordConsole(t);
    const hook = recorder();
    const h = await harness({ reconcileMs: 0 }, { deploy: hook });
    h.page.document = `<!doctype html>${viewerBuildTag("0123456789ab")}`;
    await h.pub.start();
    await h.pub.runCycle();
    assert.deepEqual(hook.calls, ["0123456789ab"], "the first status read of the run");
    await h.pub.runCycle();
    assert.deepEqual(hook.calls, ["0123456789ab", "0123456789ab"], "the next one, a reconcile");
  });

  it("says there is no build when the Worker serves a page with none", async (t) => {
    recordConsole(t);
    const hook = recorder();
    const h = await harness({}, { deploy: hook });
    h.page.document = null;
    await h.pub.start();
    await h.pub.runCycle();
    assert.deepEqual(hook.calls, [null]);
  });

  it("hands over nothing when the page did not answer as the page does", async (t) => {
    recordConsole(t);
    const hook = recorder();
    const h = await harness({}, { deploy: hook });
    h.page.respond = () => ({ status: 404 });
    await h.pub.start();
    await h.pub.runCycle();
    await sleep(30);
    assert.deepEqual(hook.calls, []);
  });

  it("tells it to stop when publishing stops, and when the settings change under it", async (t) => {
    recordConsole(t);
    const hook = recorder();
    const h = await harness({}, { deploy: hook });
    await h.pub.start();
    await h.pub.runCycle();
    const before = hook.stops;
    h.pub.stop();
    assert.equal(hook.stops, before + 1, "publishing stopped and the deployer was not told");
    await h.pub.apply();
    h.settings.enabled = false;
    const mid = hook.stops;
    await h.pub.apply();
    assert.ok(hook.stops > mid, "switching off did not stop the deployer");
  });

  it("hands a page of another protocol over with the build it serves, and is held", async (t) => {
    recordConsole(t);
    const hook = recorder();
    const h = await harness({}, { deploy: hook });
    h.page.respond = protocol2;
    await h.pub.start();
    await h.pub.runCycle();
    assert.equal(h.pub.status().lastError?.kind, "protocol");
    assert.deepEqual(hook.calls, [OLD_BUILD], "a page this server's own Worker would fix was not handed to the deployer");
  });

  it("knows a Worker of an older protocol by its document when the status path is not there (a 404), and hands its build over", async (t) => {
    recordConsole(t);
    const hook = recorder();
    const h = await harness({}, { deploy: hook });
    h.page.document = `<!doctype html>${viewerBuildTag(OLD_BUILD)}`;
    h.page.respond = (req) => (req.path.startsWith("/_publish/") ? { status: 404 } : h.page.worker(req));
    await h.pub.start();
    await h.pub.runCycle();
    assert.equal(h.pub.status().lastError?.kind, "protocol", JSON.stringify(h.pub.status().lastError));
    assert.deepEqual(hook.calls, [OLD_BUILD]);
    const asked = h.page.requests.find((r) => r.path === "/servicecue");
    assert.ok(asked, "the page's document was not read");
    assert.equal(asked.headers.authorization, undefined, "the publishing token went with a request for a public document");
  });

  it("starts again once the page is deployed from this server, and waits out the old Worker for a while first", async (t) => {
    recordConsole(t);
    const hook = recorder();
    const h = await harness({ deploySettleMs: 60_000 }, { deploy: hook });
    h.page.respond = protocol2;
    await h.pub.start();
    await h.pub.runCycle();
    assert.equal(h.pub.status().state, "problem");
    // The deploy went through, and for a moment the old Worker still answers: retried on the backoff, not held.
    hook.deployed();
    await sleep(20);
    await h.pub.runCycle();
    await waitFor(() => hook.calls.length >= 3, "the old Worker asked again after the deploy", 3000);
    assert.equal(h.pub.status().lastError?.kind, "protocol");
    // The new Worker takes over.
    h.page.respond = (req) => h.page.worker(req);
    await waitFor(() => h.pub.status().state === "publishing" && h.page.puts().length > 0, "publishing to the new Worker", 3000);
  });

  it("stays held by another protocol when nothing was deployed", async (t) => {
    recordConsole(t);
    const hook = recorder();
    const h = await harness({}, { deploy: hook });
    h.page.respond = protocol2;
    await h.pub.start();
    await h.pub.runCycle();
    await sleep(200);
    assert.equal(hook.calls.length, 1, "a held page was asked again with nothing changed");
  });
});

describe("what the old Worker refused, once the page is deployed", () => {
  const ROLES = "/_publish/v1/doc/servicecue-roles";
  const PLAN = "/_publish/v1/doc/rundown-100-1002";
  const LOGO = "/_publish/v1/asset/0123456789abcdef.png";
  const LIVE = "/_publish/v1/frame";
  const count = (h: Awaited<ReturnType<typeof harness>>, path: string) => h.page.requests.filter((r) => r.path === path).length;
  const frames = (h: Awaited<ReturnType<typeof harness>>, channel: string) => h.page.frames().filter((f) => f.channel === channel).length;

  it("is sent again: a document, a rundown on its own schedule, an image and a frame", async (t) => {
    const said = recordConsole(t);
    const hook = recorder();
    const h = await harness({ deploySettleMs: 0 }, { deploy: hook });
    h.source.data.images.set("0123456789abcdef.png", { data: new Uint8Array([137, 80, 78, 71]), mime: "image/png" });
    let old = true;
    h.page.respond = (req) => (old && ([ROLES, PLAN, LOGO].includes(req.path) || (req.path === LIVE && req.body.includes('"pco:live"'))) ? { status: 400 } : h.page.worker(req));
    await h.pub.start();
    await h.pub.runCycle();
    await h.pub.trickle();
    await h.pub.flush();
    await h.pub.runCycle();
    await h.pub.trickle();
    await h.pub.flush();
    assert.deepEqual([count(h, ROLES), count(h, PLAN), count(h, LOGO)], [1, 1, 1], "a refusal was not remembered before the deploy");
    const liveBefore = frames(h, "pco:live");
    old = false;
    hook.deployed();
    await h.pub.runCycle();
    await h.pub.trickle();
    await h.pub.flush();
    assert.ok(h.page.docs.has("servicecue-roles"), "a document the old Worker refused was not sent again after a deploy");
    assert.ok(h.page.docs.has("rundown-100-1002"), "a rundown the old Worker refused waited out its schedule after a deploy");
    assert.ok(h.page.assetNames.has("0123456789abcdef.png"), "an image the old Worker refused was not sent again after a deploy");
    assert.ok(frames(h, "pco:live") > liveBefore, "a frame the old Worker refused was not sent again after a deploy");
    assert.ok(said.text().some((l) => /^\[publish\] the page was deployed from this server, so 3 documents and 1 image it refused are sent again$/.test(l)), JSON.stringify(said.text()));
  });

  it("is not remembered while the old Worker may still be answering, just after the deploy", async (t) => {
    const said = recordConsole(t);
    const hook = recorder();
    const h = await harness({ deploySettleMs: 60_000 }, { deploy: hook });
    h.source.data.images.set("0123456789abcdef.png", { data: new Uint8Array([137, 80, 78, 71]), mime: "image/png" });
    // Each refused twice: once before the deploy, once by the old Worker still answering after it.
    const left = new Map([ROLES, LOGO, "pco:live"].map((k) => [k, 2]));
    const refuse = (k: string) => {
      const n = left.get(k) ?? 0;
      if (n > 0) left.set(k, n - 1);
      return n > 0;
    };
    h.page.respond = (req) => (refuse(req.path === LIVE && req.body.includes('"pco:live"') ? "pco:live" : req.path) ? { status: 400 } : h.page.worker(req));
    const round = async () => {
      await h.pub.runCycle();
      await h.pub.flush();
    };
    await h.pub.start();
    await round();
    hook.deployed();
    await round();
    assert.deepEqual([...left.values()], [0, 0, 0], "not everything was refused again after the deploy");
    const liveBefore = frames(h, "pco:live");
    await round();
    assert.ok(h.page.docs.has("servicecue-roles"), "a refusal from the old Worker just after the deploy kept the document off the page");
    assert.ok(h.page.assetNames.has("0123456789abcdef.png"), "a refusal from the old Worker just after the deploy kept the image off the page");
    assert.ok(frames(h, "pco:live") > liveBefore, "a refusal from the old Worker just after the deploy kept the frame off the page");
    assert.equal(said.text().filter((l) => /servicecue-roles, refused just after the page was deployed, so it is tried again/.test(l)).length, 1, JSON.stringify(said.text()));
  });
});
