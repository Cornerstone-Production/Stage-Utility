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
function install({ npmCi = 0, root = false, flags = [] }: { npmCi?: number; root?: boolean; flags?: string[] }) {
  const bin = path.join(dir, "bin");
  const state = path.join(dir, "service-state");
  fs.mkdirSync(path.join(dir, "repo", "scripts"), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(dir, "repo", "scripts", "install.sh"));
  fs.mkdirSync(bin);
  fs.writeFileSync(state, "active\n");
  const stub = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "calls"), "");
  // Every systemctl and lsof call is recorded, for a test of what a run left alone.
  stub("lsof", `echo "lsof $*" >> "${path.join(dir, "calls")}"`);
  stub("systemctl", `echo "systemctl $*" >> "${path.join(dir, "calls")}"\ncase "$1" in\n  is-active) [ "$(cat "${state}")" = active ] ;;\n  stop) echo inactive > "${state}" ;;\n  start|restart) echo active > "${state}" ;;\n  *) exit 0 ;;\nesac`);
  stub("npm", `[ "$1" = ci ] && exit ${npmCi}\nexit 0`);
  stub("node", `case "$1" in -p) echo 24 ;; -v) echo v24.0.0 ;; esac`);
  stub("id", root ? `[ "$1" = -u ] && { echo 0; exit 0; }\n[ "$1" = -un ] && { echo op; exit 0; }\nexit 0` : `[ "$1" = -u ] && { echo 1000; exit 0; }\n[ "$1" = -un ] && { echo op; exit 0; }\nexit 0`);
  for (const name of ["chown", "ffmpeg", "sleep"]) stub(name, "exit 0");
  const r = spawnSync("bash", [path.join(dir, "repo", "scripts", "install.sh"), "--data-dir", path.join(dir, "data"), "--user", "op", ...flags], {
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir },
  });
  return { status: r.status, out: r.stdout + r.stderr, service: fs.readFileSync(state, "utf8").trim(), calls: fs.readFileSync(path.join(dir, "calls"), "utf8").split("\n").filter(Boolean) };
}

describe("install.sh over a running service", () => {
  it("leaves the service running when the build fails", () => {
    const r = install({ npmCi: 1 });
    assert.notEqual(r.status, 0, r.out);
    assert.equal(r.service, "active", r.out);
  });

  it("--no-service builds and leaves a running service alone: no stop, no restart", () => {
    const r = install({ flags: ["--no-service"] });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.service, "active", r.out);
    assert.deepEqual(r.calls.filter((c) => !c.startsWith("systemctl is-")), [], "it stopped or started the service, or looked for a process to kill");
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

describe("scripts/install.sh --help", () => {
  // The header comment is a fixed block at the top. A fixed line count once ran past it
  // and printed the first lines of code.
  it("prints the header comment and nothing after it", () => {
    for (const script of ["install.sh", "uninstall.sh"]) {
      const file = path.join(path.dirname(SCRIPT), script);
      const r = spawnSync("bash", [file, "--help"], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      const lines = fs.readFileSync(file, "utf8").split("\n").slice(1);
      const header = lines.slice(0, lines.findIndex((l) => !l.startsWith("#")));
      assert.equal(r.stdout, header.map((l) => l.replace(/^# ?/, "")).join("\n") + "\n", script);
      assert.doesNotMatch(r.stdout, /set -euo|SERVICE_NAME=|^\s*(if|case|while) /m, script);
    }
  });
});

describe("scripts/install.sh systemd unit", () => {
  // The script is sourced, which defines render_unit and stops.
  const render = (vars: Record<string, string>) => {
    const r = spawnSync("bash", ["-c", `STAGE_INSTALL_SOURCED=1 . "${SCRIPT}"; REPO_ROOT="$T_REPO" NODE_BIN="$T_NODE" DATA_DIR="$T_DATA" SERVICE_USER=op render_unit`], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", ...vars },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const unitVars = (repo: string, data: string) => ({ T_REPO: repo, T_NODE: "/usr/bin/node", T_DATA: data });

  it("quotes ExecStart and Environment, and leaves WorkingDirectory bare, for paths with spaces", () => {
    const unit = render(unitVars("/srv/My Projects/stage", "/mnt/data disk/su"));
    assert.match(unit, /^WorkingDirectory=\/srv\/My Projects\/stage$/m);
    assert.match(unit, /^Environment="STAGE_UTILITY_DATA=\/mnt\/data disk\/su"$/m);
    assert.match(unit, /^ExecStart="\/usr\/bin\/node" --import tsx "\/srv\/My Projects\/stage\/server\.ts"$/m);
  });

  it("escapes the characters systemd reads in a value: quote, backslash, % and $", () => {
    const unit = render(unitVars('/srv/a"b\\c%d$e', "/d"));
    assert.match(unit, /^WorkingDirectory=\/srv\/a"b\\c%%d\$e$/m);
    assert.match(unit, /^ExecStart="\/usr\/bin\/node" --import tsx "\/srv\/a\\"b\\\\c%%d\$\$e\/server\.ts"$/m);
  });
});
