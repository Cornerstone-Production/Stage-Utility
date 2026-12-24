// kick-canary-child.ts — run by relaunch.test.ts as its own `node --test`
// process. Starts a real relaunch kick for a fake server through the stand-in
// launchctl (launchctl-stub.ts), with a canary launchctl ($CANARY_DIR) on PATH
// right behind it, then fails on purpose before the kick has happened. The
// parent asserts the canary was never called: a failed test's teardown must not
// leave a helper that finds a launchctl other than the stand-in.

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "kick-canary-data-"));
process.env.STAGE_UTILITY_DATA = data;
process.once("exit", () => fs.rmSync(data, { recursive: true, force: true }));
const { scheduleRelaunch } = await import("../update/relaunch.js");
const { launchctlStub } = await import("./launchctl-stub.js");
const { ownProcess, pidOrThrow } = await import("./own-process.js");
const { DAEMON_LABEL } = await import("../update/launchd-label.js");

test("a kick test that fails part-way", (t) => {
  const stub = launchctlStub(fs.mkdtempSync(path.join(os.tmpdir(), "kick-canary-stub-")));
  t.after(() => stub.dispose());
  const server = ownProcess(pidOrThrow(Number(spawnSync("sh", ["-c", "sleep 3 >/dev/null 2>&1 & echo $!"], { encoding: "utf8" }).stdout.trim())));
  stub.adopt(server);
  scheduleRelaunch({
    kind: "tarball",
    appRoot: "/usr/local/stage-utility/current",
    platform: "darwin",
    env: stub.env({ ...process.env, XPC_SERVICE_NAME: DAEMON_LABEL }, server.pid, { behind: process.env.CANARY_DIR }),
    probe: () => "not-loaded",
    log: { log: () => {}, error: () => {} },
    pid: server.pid,
    logFile: () => "",
    launchctl: stub.launchctl,
    spawn: (command, args, options) => {
      const child = spawn(command, args, options);
      stub.helper(child.pid);
      return child;
    },
  });
  throw new Error("failing part-way, on purpose");
});
