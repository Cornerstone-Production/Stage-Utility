// scripts/lint-shell.sh is the ShellCheck gate, so a script it quietly stops linting, or a
// suppression it lets through, is a hole in the one check that reads the installers that
// run as root. Each case here is a shape the first version passed.
//
// The cases run the real script in a throwaway git repo with a stand-in `shellcheck` that
// reports clean, so what they test is the script's own discovery and suppression rules and
// not whichever ShellCheck release this machine (or CI) has installed.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(ROOT, "scripts", "lint-shell.sh");

/** Every script scripts/lint-shell.sh lints, sorted, one per line: a new script is added here on purpose. */
const LINTED = [
  "helper/macos/build-app.sh",
  "helper/macos/build-cef-host.sh",
  "helper/macos/fetch-cef.sh",
  "helper/macos/test.sh",
  "install.sh",
  "scripts/build-artifacts.sh",
  "scripts/install.sh",
  "scripts/kiosk/install-linux.sh",
  "scripts/kiosk/install-macos.sh",
  "scripts/lint-shell.sh",
  "scripts/pack-web-build.sh",
  "scripts/release-level.sh",
  "scripts/release-manifest.sh",
  "scripts/release-pending.sh",
  "scripts/release-signing-dry-run.sh",
  "scripts/sign-release-assets.sh",
  "scripts/stage-upgrade",
  "scripts/survival/lib.sh",
  "scripts/survival/run-linux.sh",
  "scripts/survival/run-macos.sh",
  "scripts/uninstall.sh",
  "scripts/update.sh",
  "scripts/verify-node-checksums.sh",
];

/** A repo holding `files` and a copy of the script, run with a clean-reporting ShellCheck. */
function lint(files: Record<string, string>, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "su-lint-shell-"));
  try {
    fs.mkdirSync(path.join(repo, "bin"));
    fs.writeFileSync(path.join(repo, "bin", "shellcheck"), '#!/bin/sh\n[ "$1" = --version ] && echo "version: 0.0.0"\nexit 0\n', { mode: 0o755 });
    fs.mkdirSync(path.join(repo, "scripts"));
    fs.copyFileSync(SCRIPT, path.join(repo, "scripts", "lint-shell.sh"));
    fs.chmodSync(path.join(repo, "scripts", "lint-shell.sh"), 0o755);
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), text);
    }
    const git = (...a: string[]) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
    git("init", "-q");
    git("add", "scripts", ...Object.keys(files));
    const env = { PATH: `${path.join(repo, "bin")}${path.delimiter}${process.env["PATH"] ?? ""}`, HOME: repo };
    const r = spawnSync("bash", ["scripts/lint-shell.sh", ...args], { cwd: repo, encoding: "utf8", env });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

describe("scripts/lint-shell.sh", () => {
  it("lints exactly the shell scripts this repo tracks", () => {
    const r = spawnSync("bash", [SCRIPT, "--list"], { cwd: ROOT, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.split("\n").filter(Boolean), LINTED);
  });

  it("finds an extensionless script by its shebang, CRLF or not, and leaves other languages alone", () => {
    const r = lint({
      "tools/lf": "#!/bin/sh\necho hi\n",
      "tools/crlf": "#!/bin/sh\r\necho hi\r\n",
      "tools/env-bash": "#!/usr/bin/env bash\r\necho hi\r\n",
      "tools/python": "#!/usr/bin/env python3\nprint(1)\n",
    }, "--list");
    assert.deepEqual(r.stdout.split("\n").filter(Boolean), ["scripts/lint-shell.sh", "tools/crlf", "tools/env-bash", "tools/lf"]);
  });

  const withDirective = (line: string) => lint({ "a.sh": `#!/bin/sh\n${line}\ntrue\n` });

  it("passes a suppression that names its checks, with a reason that may mention disable=", () => {
    for (const ok of ["# shellcheck disable=SC2086 # split on purpose", "# shellcheck disable=SC2034,SC2154 # set elsewhere", "# shellcheck source=/dev/null disable=SC1090", "# shellcheck disable=SC2034 # not disable=all"]) {
      const r = withDirective(ok);
      assert.equal(r.status, 0, `${ok}: ${r.stderr}`);
    }
  });

  it("fails a disable that names no check, wherever it sits on the directive", () => {
    const bad: [string, string][] = [
      ["# shellcheck disable=all", "disable=all"],
      ["# shellcheck disable=SC2034 disable=all", "disable=all"],
      ["# shellcheck disable=SC2034,all", "disable=SC2034,all"],
      ["# shellcheck disable=SC2034 disable=SC1000-SC9999", "disable=SC1000-SC9999"],
      ["# shellcheck disable= # why", "disable="],
    ];
    for (const [line, word] of bad) {
      const r = withDirective(line);
      assert.equal(r.status, 1, line);
      assert.match(r.stderr, /must name the check it silences/, line);
      assert.ok(r.stderr.split("\n").includes(`a.sh:2: ${word}`), `${line}: ${r.stderr}`);
    }
  });
});
