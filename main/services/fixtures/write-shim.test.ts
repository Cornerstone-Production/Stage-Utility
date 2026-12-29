import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { scratchDir } from "./scratch-dir.js";
import { writeShim } from "./write-shim.js";

const skip = process.platform === "win32" ? "a shell stand-in is for macOS and Linux" : false;
const run = (cmd: string, dir: string, cwd = dir) => spawnSync("/bin/sh", ["-c", cmd], { cwd, encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin` } });

describe("writeShim", { skip }, () => {
  it("is what a script finds first on PATH, with the call's arguments and its own exit status", (t) => {
    const dir = scratchDir(t);
    assert.equal(writeShim(dir, "date", 'printf "[%s]" "$@"\nexit 3'), path.join(dir, "date"));
    const r = run('date "a b" c', dir, "/");
    assert.deepEqual([r.stdout, r.status], ["[a b][c]", 3]);
  });

  it("writes a body with its own #! line as it is", (t) => {
    const dir = scratchDir(t);
    const body = "#!/bin/bash\nx=(one two); echo ${x[1]}\n";
    assert.equal(readFileSync(writeShim(dir, "tool", body), "utf8"), body);
    assert.equal(run("tool", dir).stdout, "two\n");
  });

  it("replaces a link to a real program, and leaves the program alone", (t) => {
    const dir = scratchDir(t);
    const real = path.join(scratchDir(t), "real");
    writeFileSync(real, "the real one");
    symlinkSync(real, path.join(dir, "tool"));
    writeShim(dir, "tool", "echo stand-in");
    assert.equal(readFileSync(real, "utf8"), "the real one");
    assert.equal(run("tool", dir).stdout, "stand-in\n");
  });

  it("can be run whatever was there before, and whatever the umask", (t) => {
    const dir = scratchDir(t);
    writeFileSync(path.join(dir, "date"), "", { mode: 0o600 });
    const umask = process.umask(0o777);
    try {
      writeShim(dir, "date", "echo first");
      writeShim(dir, "uname", "echo second");
    } finally {
      process.umask(umask);
    }
    assert.equal(run("date; uname", dir).stdout, "first\nsecond\n");
  });

  it("refuses a relative folder, a missing one, and a name that is a path", (t) => {
    const dir = scratchDir(t);
    assert.throws(() => writeShim("bin", "date", ""), /not an absolute path/);
    assert.throws(() => writeShim(path.join(dir, "gone"), "date", ""), /ENOENT/);
    for (const name of ["", ".", "..", "sub/date", "../date"]) assert.throws(() => writeShim(dir, name, ""), /is not the name of a program/);
  });
});
