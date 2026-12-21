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

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "stage-upgrade");

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-upgrade-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

interface World {
  /** The keg brew links to, as its Cellar directory name. */
  keg?: string;
  /** What `brew services list` does. */
  services?: "listed" | "absent" | "fails";
  /** What /api/version answers; nothing means nothing listens. */
  answers?: string;
}

function run({ keg = "1.2.3", services = "listed", answers }: World) {
  const bin = path.join(dir, "bin");
  const prefix = path.join(dir, "prefix");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(prefix, "opt"), { recursive: true });
  fs.symlinkSync(`../Cellar/stage-utility-beta/${keg}`, path.join(prefix, "opt", "stage-utility-beta"));
  const list = {
    listed: 'echo "Name Status User File"; echo "stage-utility-beta started op ~/Library/LaunchAgents/homebrew.mxcl.stage-utility-beta.plist"',
    absent: 'echo "Name Status User File"',
    fails: 'echo "Error: another brew process is running" >&2; exit 1',
  }[services];
  fs.writeFileSync(
    path.join(bin, "brew"),
    `#!/bin/bash\ncase "$1 $2" in\n  "services list") ${list} ;;\n  --prefix*) echo "${prefix}" ;;\n  *) exit 0 ;;\nesac\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(bin, "curl"), answers === undefined ? "#!/bin/sh\nexit 7\n" : `#!/bin/sh\nprintf '%s' '${answers}'\n`, { mode: 0o755 });
  for (const stub of ["launchctl", "sleep"]) fs.writeFileSync(path.join(bin, stub), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const r = spawnSync("bash", [SCRIPT], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir } });
  return { status: r.status, out: r.stdout, err: r.stderr };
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
});
