// What `npm test` gives every test's process (TEST_ENV in run-tests.ts), seen from inside one.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { it } from "node:test";

import { scratchDir } from "../main/services/fixtures/scratch-dir.js";

const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0;
if (!pwsh && process.env.UPDATE_REQUIRE_PWSH === "1") throw new Error("UPDATE_REQUIRE_PWSH=1 but pwsh is not installed");

// XDG_CACHE_HOME moves the folder on Linux and macOS only.
const skip = process.platform === "win32" ? "PowerShell's cache folder cannot be moved here" : pwsh ? false : "pwsh is not installed";

it("a PowerShell a test starts does not write the startup file all of them would share", { skip }, (t) => {
  const cache = scratchDir(t);
  const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "'ran'"], { encoding: "utf8", env: { ...process.env, XDG_CACHE_HOME: cache } });
  assert.equal(r.stdout.trim(), "ran", r.stderr);
  const written = fs.readdirSync(cache, { recursive: true, encoding: "utf8" });
  assert.deepEqual(written.filter((f) => path.basename(f).startsWith("StartupProfileData")), [], "it kept a startup file, so the ones running beside it could read it half written; is this run by scripts/run-tests.ts, which gives the setting?");
});
