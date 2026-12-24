// scripts/stage-upgrade, run for real with brew, curl, launchctl and sleep stood in
// for: it may report success only when the server answers as the version brew just
// installed, and a brew that cannot list its services is a failure, not "no service".

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { EXIT_BOUND_MS, EXIT_WAIT_SEC } from "../main/services/exit-bound.ts";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "stage-upgrade");

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-upgrade-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

interface World {
  /** The keg brew links to once `brew upgrade` has run, as its Cellar directory name. */
  keg?: string;
  /** The keg linked before the upgrade; the same as `keg` means nothing to upgrade. */
  from?: string;
  /** Which formulas are installed (an opt symlink each). */
  installed?: string[];
  /** Arguments to the script. */
  args?: string[];
  /** What `brew services list` does. */
  services?: "listed" | "absent" | "fails";
  /** What /api/version answers; nothing means nothing listens. */
  answers?: string;
  /** `brew upgrade` fails, and the service is down once it has: brew stopped it before failing. */
  upgradeStops?: boolean;
  /** `brew upgrade` fails without having stopped anything. */
  upgradeFails?: boolean;
  /** `uname` says Darwin, so the launchd steps run. */
  darwin?: boolean;
  /** `brew services restart` fails, as launchd refusing a stale label makes it. */
  restartRefused?: boolean;
}

function run({ keg = "1.2.3", from = "1.2.2", installed = ["stage-utility"], args = [], services = "listed", answers, upgradeStops, upgradeFails, darwin, restartRefused }: World) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir);
  const bin = path.join(dir, "bin");
  const prefix = path.join(dir, "prefix");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(prefix, "opt"), { recursive: true });
  for (const f of installed) fs.symlinkSync(`../Cellar/${f}/${from}`, path.join(prefix, "opt", f));
  const formula = args[0] ?? (installed.includes("stage-utility-beta") && !installed.includes("stage-utility") ? "stage-utility-beta" : "stage-utility");
  const list = {
    listed: `echo "Name Status User File"; echo "${formula} started op ~/Library/LaunchAgents/homebrew.mxcl.${formula}.plist"`,
    absent: 'echo "Name Status User File"',
    fails: 'echo "Error: another brew process is running" >&2; exit 1',
  }[services];
  const calls = path.join(dir, "brew-calls");
  const stopped = path.join(dir, "stopped");
  const launchctlCalls = path.join(dir, "launchctl-calls");
  const upgrade = upgradeStops ? `touch "${stopped}"; exit 1` : upgradeFails ? "exit 1" : `ln -sfn "../Cellar/$2/${keg}" "${prefix}/opt/$2"`;
  // `brew upgrade` relinks the formula to the keg the world says it lands on.
  fs.writeFileSync(
    path.join(bin, "brew"),
    `#!/bin/bash\necho "$*" >> "${calls}"\ncase "$1 $2" in\n  "services list") ${list} ;;\n  "upgrade "*) ${upgrade} ;;\n  "services restart") rm -f "${stopped}"${restartRefused ? "; exit 1" : ""} ;;\n  --prefix*) echo "${prefix}" ;;\n  *) exit 0 ;;\nesac\n`,
    { mode: 0o755 },
  );
  // A brew that stopped the service leaves nothing answering until the service is restarted.
  fs.writeFileSync(path.join(bin, "curl"), answers === undefined ? "#!/bin/sh\nexit 7\n" : `#!/bin/sh\n[ -e "${stopped}" ] && exit 7\nprintf '%s' '${answers}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "launchctl"), `#!/bin/sh\necho "$*" >> "${launchctlCalls}"\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  if (darwin) fs.writeFileSync(path.join(bin, "uname"), "#!/bin/sh\necho Darwin\n", { mode: 0o755 });
  const r = spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir } });
  const brewCalls = fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean) : [];
  const launchctl = fs.existsSync(launchctlCalls) ? fs.readFileSync(launchctlCalls, "utf8").split("\n").filter(Boolean) : [];
  return { status: r.status, out: r.stdout, err: r.stderr, brewCalls, launchctl };
}

describe("stage-upgrade", () => {
  it("reports the server up when it answers as the version just installed", () => {
    const r = run({ answers: '{"version":"1.2.3","pid":42}' });
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /==> Up: \{"version":"1\.2\.3"/);
  });

  it("reads the version from JSON with spaces in it", () => {
    const r = run({ answers: '{ "version" : "1.2.3", "pid": 42 }' });
    assert.equal(r.status, 0, r.err);
  });

  it("reads a keg with a formula revision as its version", () => {
    const r = run({ keg: "1.2.3_1", answers: '{"version":"1.2.3"}' });
    assert.equal(r.status, 0, r.err);
  });

  it("fails, naming both versions, when the server answers as another version", () => {
    const r = run({ answers: '{"version":"1.2.2","pid":42}' });
    assert.equal(r.status, 1, r.out);
    assert.doesNotMatch(r.out, /==> Up:/);
    assert.match(r.err, /answers 1\.2\.2, not 1\.2\.3, the version just installed/);
  });

  it("fails when brew cannot list its services, rather than reading it as no service", () => {
    const r = run({ services: "fails", answers: '{"version":"1.2.3"}' });
    assert.equal(r.status, 1, r.out);
    assert.doesNotMatch(r.out, /nothing to restart/);
    assert.match(r.err, /brew services list failed/);
  });

  it("leaves a formula that is not a service alone", () => {
    const r = run({ services: "absent" });
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /not set up as a service here; nothing to restart/);
  });

  it("fails when nothing answers", () => {
    const r = run({});
    assert.equal(r.status, 1, r.out);
    assert.match(r.err, /did not come back on http:\/\/127\.0\.0\.1:8788\/api\/version/);
  });

  it("upgrades the stable formula by default", () => {
    const r = run({ answers: '{"version":"1.2.3"}' });
    assert.ok(r.brewCalls.includes("upgrade stage-utility"), r.brewCalls.join("\n"));
    assert.ok(!r.brewCalls.some((c) => c.includes("stage-utility-beta")), r.brewCalls.join("\n"));
  });

  it("follows an install that is only the beta formula", () => {
    const r = run({ installed: ["stage-utility-beta"], answers: '{"version":"1.2.3"}' });
    assert.ok(r.brewCalls.includes("upgrade stage-utility-beta"), r.brewCalls.join("\n"));
  });

  it("upgrades the beta formula when asked for it", () => {
    const r = run({ args: ["stage-utility-beta"], installed: ["stage-utility", "stage-utility-beta"], answers: '{"version":"1.2.3"}' });
    assert.ok(r.brewCalls.includes("upgrade stage-utility-beta"), r.brewCalls.join("\n"));
    assert.ok(!r.brewCalls.includes("upgrade stage-utility"), r.brewCalls.join("\n"));
  });

  // The server leaves through its way out (shutdown.ts) before launchd lets the
  // label go, so the wait for it is the one every waiter on the way out uses.
  it("waits EXIT_WAIT_SEC for a stale label to go when launchd refuses the restart", () => {
    const r = run({ darwin: true, restartRefused: true, answers: '{"version":"1.2.3"}' });
    const polls = r.launchctl.filter((c) => c.startsWith("print ")).length;
    assert.ok(polls * 0.2 * 1000 > EXIT_BOUND_MS, `the wait gives up after ${polls * 0.2} s, inside the way out (${EXIT_BOUND_MS} ms)`);
    assert.equal(polls * 0.2, EXIT_WAIT_SEC);
  });

  it("refuses a formula it does not know, before brew runs at all", () => {
    for (const bad of ["evil", "stage-utility-beta;id", "--HEAD", "other/tap/stage-utility"]) {
      const r = run({ args: [bad] });
      assert.notEqual(r.status, 0, bad);
      assert.match(r.err, /unknown formula/, bad);
      assert.deepEqual(r.brewCalls, [], bad);
    }
  });

  it("does not restart when the upgrade changed nothing", () => {
    const r = run({ from: "1.2.3", keg: "1.2.3", answers: '{"version":"1.2.3"}' });
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /already at 1\.2\.3; nothing changed, not restarting/);
    assert.ok(!r.brewCalls.some((c) => c.startsWith("services restart")), r.brewCalls.join("\n"));
  });

  it("restarts when the installed version changed", () => {
    const r = run({ answers: '{"version":"1.2.3"}' });
    assert.match(r.out, /Upgraded stage-utility: 1\.2\.2 -> 1\.2\.3; restarting/);
    assert.ok(r.brewCalls.includes("services restart stage-utility"), r.brewCalls.join("\n"));
  });

  it("restarts for a formula revision bump", () => {
    const r = run({ from: "1.2.3", keg: "1.2.3_1", answers: '{"version":"1.2.3"}' });
    assert.ok(r.brewCalls.includes("services restart stage-utility"), r.brewCalls.join("\n"));
  });

  it("starts the service again when brew upgrade failed after stopping it", () => {
    const r = run({ upgradeStops: true, answers: '{"version":"1.2.2"}' });
    assert.equal(r.status, 1, r.out);
    assert.ok(r.brewCalls.includes("services restart stage-utility"), r.brewCalls.join("\n"));
    assert.match(r.err, /brew upgrade failed and stopped the service; starting it again/);
    assert.match(r.err, /Up again/);
  });

  it("leaves a service alone when brew upgrade failed and it is still answering", () => {
    const r = run({ upgradeFails: true, answers: '{"version":"1.2.2"}' });
    assert.equal(r.status, 1, r.out);
    assert.ok(!r.brewCalls.some((c) => c.startsWith("services restart")), r.brewCalls.join("\n"));
    assert.match(r.err, /brew upgrade failed; the service was not stopped, so it is left alone/);
  });

  it("forces the spawn without -k, so a server that is still starting is not killed", () => {
    const r = run({ darwin: true });
    assert.equal(r.status, 1, r.out);
    const kicks = r.launchctl.filter((c) => c.startsWith("kickstart"));
    assert.equal(kicks.length, 1, r.launchctl.join("\n"));
    assert.doesNotMatch(kicks[0], /(^| )-\w*k/, kicks[0]);
  });
});
