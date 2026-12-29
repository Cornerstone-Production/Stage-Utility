// is-main.test.ts — a script knows it is the one that was run, on Windows too.
//
// manifest-changed.ts decided that with `import.meta.url.endsWith(argv[1].split("/").pop())`.
// On Windows argv[1] has backslashes, so that is never true: the script printed nothing, and
// the update read that as "no dependency changed" and skipped `npm ci`. Every script that runs
// itself now asks isMain; this holds it to Windows-shaped input, and runs each real script.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { isMain } from "./is-main.ts";

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));

describe("isMain", () => {
  test("on Windows a symlinked invocation is the script too, whatever the case of its real path", () => {
    const real = (p: string) => (p.toLowerCase() === "c:\\links\\run.ts" ? "C:\\Repo\\scripts\\run.ts" : p);
    assert.equal(isMain("file:///c:/repo/scripts/run.ts", "C:\\links\\run.ts", { windows: true, realpath: real }), true);
    assert.equal(isMain("file:///c:/repo/scripts/run.ts", "C:\\links\\other.ts", { windows: true, realpath: real }), false);
  });


  test("is true for the script itself, however the host writes its path", () => {
    assert.equal(isMain("file:///C:/repo/scripts/manifest-changed.ts", "C:\\repo\\scripts\\manifest-changed.ts", { windows: true }), true);
    assert.equal(isMain("file:///C:/repo/scripts/manifest-changed.ts", "c:\\repo\\scripts\\.\\manifest-changed.ts", { windows: true }), true, "a drive letter's case");
    assert.equal(isMain(`file://${SCRIPTS}/is-main.ts`, path.join(SCRIPTS, "is-main.ts")), true);
  });

  test("on a Windows host, with no option given, reads Windows paths and ignores case", () => {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      assert.equal(isMain("file:///C:/repo/scripts/a.mjs", "c:\\REPO\\scripts\\a.mjs"), true);
      assert.equal(isMain("file:///C:/repo/scripts/a.mjs", "C:\\other\\a.mjs"), false);
      Object.defineProperty(process, "platform", { value: "linux" });
      assert.equal(isMain("file:///repo/Scripts/a.mjs", "/repo/scripts/a.mjs"), false, "case matters off Windows");
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });

  test("is false for another script of the same name elsewhere, and for no script", () => {
    assert.equal(isMain("file:///C:/repo/scripts/x.mjs", "C:\\other\\scripts\\x.mjs", { windows: true }), false);
    assert.equal(isMain("file:///repo/scripts/x.mjs", "/other/x.mjs"), false);
    assert.equal(isMain("file:///repo/scripts/x.mjs", undefined), false);
    assert.equal(isMain("file:///repo/scripts/x.mjs", ""), false);
  });

  test("follows a symlink to the script", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "is-main-"));
    try {
      const link = path.join(dir, "link.mjs");
      fs.symlinkSync(path.join(SCRIPTS, "is-main.ts"), link);
      assert.equal(isMain(`file://${SCRIPTS}/is-main.ts`, link), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("every script that runs itself asks it", () => {
  test("and runs when started by its own path, which is the decision isMain makes", () => {
    // Real runs: each of these printed nothing, or did nothing, when the check was false.
    const manifest = spawnSync(process.execPath, [path.join(SCRIPTS, "manifest-changed.ts"), "HEAD", "HEAD"], { encoding: "utf8" });
    assert.equal(manifest.stdout, '{"deps":false,"manifest":false,"runtime":false}');
    const inputs = spawnSync(process.execPath, [path.join(SCRIPTS, "build-inputs.ts")], { input: "renderer/x.ts\n", encoding: "utf8" });
    assert.equal(inputs.stdout, "true");
  });

  test("none of them decides it from a suffix of the URL", () => {
    const offenders = fs
      .readdirSync(SCRIPTS)
      .filter((f) => /\.(mjs|ts)$/.test(f) && !f.endsWith(".test.ts"))
      .filter((f) => /import\.meta\.url\s*(\.endsWith|===\s*pathToFileURL)|\.split\("\/"\)\.pop\(\)/.test(fs.readFileSync(path.join(SCRIPTS, f), "utf8")));
    assert.deepEqual(offenders, []);
  });
});
