// The app name's one length rule, through the route both Branding and the
// sidebar's name field save with, and through a config restore.

import assert from "node:assert/strict";
import { test } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("app-name-");

const { brandingRoutes } = await import("./routes/branding-routes.js");
const { callRoute } = await import("./routes/route-harness.js");
const { stageController } = await import("./stage-controller.js");
const { settingsRestoreCheck } = await import("./settings-restore-check.js");
const { MAX_APP_NAME } = await import("./app-name.js");

const post = (name: string) => callRoute(brandingRoutes, "/api/branding", { method: "POST", body: { name } });

test("a name at the limit saves, and one past it is refused and changes nothing", async () => {
  const fits = "N".repeat(MAX_APP_NAME);
  assert.equal((await post(fits)).status, 200);
  assert.equal(stageController.getState().appName, fits);
  const res = await post("N".repeat(MAX_APP_NAME + 1));
  assert.equal(res.status, 400);
  assert.match(res.body, /longer than 80 characters/);
  assert.equal(stageController.getState().appName, fits);
});

test("a restore keeps a longer name from a backup taken before the limit", async () => {
  const long = "N".repeat(MAX_APP_NAME + 1);
  const result = await settingsRestoreCheck({ appName: long });
  assert.ok(result.ok, "a backup with a long app name was refused whole");
  assert.equal((result.value as { appName?: string }).appName, long);
});

test("a name that is not one line is refused and changes nothing", async () => {
  assert.equal((await post("Before")).status, 200);
  for (const name of ["Line one\nLine two", "A\rB", "A\tB", "A‮B", "A B"]) {
    const res = await post(name);
    assert.equal(res.status, 400, `${JSON.stringify(name)} was saved`);
    assert.deepEqual(res.json, { error: "the app name must be one line of text" });
  }
  assert.equal(stageController.getState().appName, "Before");
  assert.equal((await post("  Spaced at the ends  ")).status, 200, "space at either end is trimmed, not refused");
});

test("a restore keeps a name that is not one line, as it does a long one", async () => {
  const result = await settingsRestoreCheck({ appName: "Line one\nLine two" });
  assert.ok(result.ok, "a backup with a two-line app name was refused whole");
});
