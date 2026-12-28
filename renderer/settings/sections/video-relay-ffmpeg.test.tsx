// video-relay-ffmpeg.test.tsx — Advanced's ffmpeg row: the status read from
// GET /api/video/ffmpeg, a missing ffmpeg naming its install command, and Save
// PATCHing the path and showing the fresh status.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();

const { render, cleanup, fireEvent, screen } = await import("@testing-library/react");
const { __resetReplayCacheForTests } = await import("../../lib/api.js");
const { VideoRelayFfmpegPanel } = await import("./video-relay-ffmpeg.js");

type FfmpegStatus = import("@main/types/video").FfmpegStatus;

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => {
  cleanup();
  __resetReplayCacheForTests();
  initial = MISSING;
  readsToFail = 0;
  holdRead = false;
  net.requests.length = 0;
});

const MISSING: FfmpegStatus = { ok: false, reason: "ffmpeg is not installed on this server", hint: "brew install ffmpeg" };
const FOUND: FfmpegStatus = { ok: true, version: "9.0", source: "configured" };

let initial: FfmpegStatus = MISSING;
let readsToFail = 0;
let holdRead = false;
const net = fakeNetwork({
  "GET /api/video/ffmpeg": () => {
    if (holdRead) return new Promise(() => {});
    if (readsToFail-- > 0) return reply(500, { error: "server is busy" });
    return { path: "", status: initial };
  },
  "PATCH /api/video/ffmpeg": { status: FOUND },
});

test("a missing ffmpeg says so and names the install command", async () => {
  render(<VideoRelayFfmpegPanel />);
  await settle();
  await eventually(() => {
    const line = screen.getByRole("status").textContent ?? "";
    assert.match(line, /ffmpeg is not installed on this server/);
    assert.match(line, /brew install ffmpeg/);
  });
});

test("Save PATCHes the path and shows the status it answers with", async () => {
  render(<VideoRelayFfmpegPanel />);
  await settle();
  await eventually(() => assert.equal(screen.getByRole("textbox", { name: "ffmpeg path" }).hasAttribute("disabled"), false));
  fireEvent.change(screen.getByRole("textbox", { name: "ffmpeg path" }), { target: { value: "/opt/x/ffmpeg" } });
  fireEvent.click(screen.getByRole("button", { name: "Save and check again" }));
  await settle();
  await eventually(() => assert.equal(screen.getByRole("status").textContent, "ffmpeg 9.0, at the path set above"));
  const patched = net.sent("PATCH /api/video/ffmpeg")[0];
  assert.deepEqual(patched?.body, { path: "/opt/x/ffmpeg" });
});

test("a failed first read shows the error with Retry, leaves the path editable, and Retry reads again", async () => {
  readsToFail = 1;
  render(<VideoRelayFfmpegPanel />);
  await settle();
  await eventually(() => assert.match(screen.getByRole("alert").textContent ?? "", /busy|500|failed/i));
  assert.equal(screen.getByRole("textbox", { name: "ffmpeg path" }).hasAttribute("disabled"), false, "the controls are not left disabled");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await settle();
  await eventually(() => assert.match(screen.getByRole("status").textContent ?? "", /not installed/));
  assert.equal(screen.queryByRole("button", { name: "Retry" }), null);
  assert.equal(net.requests.filter((call) => call.method === "GET").length, 2);
});

test("until the first read answers, the status line says Checking and the path is disabled", async () => {
  holdRead = true;
  render(<VideoRelayFfmpegPanel />);
  await settle();
  assert.equal(screen.getByRole("status").textContent, "Checking…");
  assert.equal(screen.getByRole("textbox", { name: "ffmpeg path" }).hasAttribute("disabled"), true);
});

test("a found ffmpeg says how it was found, and no folder", async () => {
  for (const [source, words] of [["automatic", "found automatically"], ["homebrew", "found in a Homebrew folder"]] as const) {
    initial = { ok: true, version: "9.0", source };
    render(<VideoRelayFfmpegPanel />);
    await settle();
    await eventually(() => assert.equal(screen.getByRole("status").textContent, `ffmpeg 9.0, ${words}`));
    cleanup();
  }
});
