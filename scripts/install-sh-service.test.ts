// scripts/install.sh, re-run to update a checkout, must not leave the running
// service stopped when the install fails. It runs for real from a copy, with
// systemctl, npm, node, lsof and the root-only commands stood in for; systemctl
// keeps the service's state in a file so a test reads where the run left it.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "install.sh");

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "install-sh-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Run a copy of install.sh over an active service; returns its exit and the service's state after. */
function install({ npmCi = 0, root = false }: { npmCi?: number; root?: boolean }) {
  const bin = path.join(dir, "bin");
  const state = path.join(dir, "service-state");
  fs.mkdirSync(path.join(dir, "repo", "scripts"), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(dir, "repo", "scripts", "install.sh"));
  fs.mkdirSync(bin);
  fs.writeFileSync(state, "active\n");
  const stub = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub("systemctl", `case "$1" in\n  is-active) [ "$(cat "${state}")" = active ] ;;\n  stop) echo inactive > "${state}" ;;\n  start|restart) echo active > "${state}" ;;\n  *) exit 0 ;;\nesac`);
  stub("npm", `[ "$1" = ci ] && exit ${npmCi}\nexit 0`);
  stub("node", `case "$1" in -p) echo 24 ;; -v) echo v24.0.0 ;; esac`);
  stub("id", root ? `[ "$1" = -u ] && { echo 0; exit 0; }\n[ "$1" = -un ] && { echo op; exit 0; }\nexit 0` : `[ "$1" = -u ] && { echo 1000; exit 0; }\n[ "$1" = -un ] && { echo op; exit 0; }\nexit 0`);
  for (const name of ["lsof", "chown", "ffmpeg", "sleep"]) stub(name, "exit 0");
  const r = spawnSync("bash", [path.join(dir, "repo", "scripts", "install.sh"), "--data-dir", path.join(dir, "data"), "--user", "op"], {
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir },
  });
  return { status: r.status, out: r.stdout + r.stderr, service: fs.readFileSync(state, "utf8").trim() };
}

describe("install.sh over a running service", () => {
  it("leaves the service running when the build fails", () => {
    const r = install({ npmCi: 1 });
    assert.notEqual(r.status, 0, r.out);
    assert.equal(r.service, "active", r.out);
  });

  // The unit file is written to /etc/systemd/system, which a non-root test cannot
  // write: that refusal is the failure after the stop. As root the write would
  // land on this machine, so the case is not run there.
  it("starts the service again when the install fails after stopping it", { skip: process.getuid?.() === 0 }, () => {
    const r = install({ root: true });
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /Install failed after stopping stage-utility; starting it again on the build it had/);
    assert.equal(r.service, "active", r.out);
  });
});
