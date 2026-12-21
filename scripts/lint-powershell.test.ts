// scripts/lint-powershell.ps1 fails a SuppressMessageAttribute that carries no
// Justification, which PSScriptAnalyzer itself honours silently. The rule is PowerShell
// (it walks the script's own AST), so these cases run the real script under pwsh:
//
//   - the rule, over fixture files, through the script's -CheckSuppressionsIn mode
//   - the wiring, the whole script in a throwaway git repo whose linted file holds a bare
//     suppression, which must exit 1 naming it (needs PSScriptAnalyzer as well)
//
// They skip, loudly, where pwsh (or the module, for the second) is not installed. The CI
// job that runs the script itself (.github/workflows/psscriptanalyzer.yml) has both, and a
// bare suppression turns that job red the same way.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(ROOT, "scripts", "lint-powershell.ps1");

const pwsh = (...args: string[]) => spawnSync("pwsh", ["-NoProfile", ...args], { encoding: "utf8" });
const hasPwsh = pwsh("-Command", "1").status === 0;
const hasAnalyzer = hasPwsh && pwsh("-Command", "if (Get-Module -ListAvailable -Name PSScriptAnalyzer) { exit 0 } else { exit 1 }").status === 0;

const suppress = (args: string) => `function f {\n  [Diagnostics.CodeAnalysis.SuppressMessageAttribute(${args})]\n  param()\n}\n`;

function tmp<T>(fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "su-lint-ps-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("scripts/lint-powershell.ps1 suppressions", { skip: hasPwsh ? false : "pwsh is not installed" }, () => {
  const check = (source: string): string[] =>
    tmp((dir) => {
      const file = path.join(dir, "fixture.ps1");
      fs.writeFileSync(file, source);
      const r = pwsh("-File", SCRIPT, "-CheckSuppressionsIn", file);
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.split("\n").filter(Boolean);
    });

  it("passes a suppression that says why", () => {
    assert.deepEqual(check(suppress("'PSAvoidUsingWriteHost', '', Justification = 'the installer talks to a person'")), []);
    assert.deepEqual(check(suppress("'PSAvoidUsingWriteHost', '', Justification = \"quoted\"")), []);
  });

  it("names a suppression with no Justification, an empty one or a blank one, by line", () => {
    for (const args of ["'PSAvoidUsingWriteHost', ''", "'PSAvoidUsingWriteHost', '', Justification = ''", "'PSAvoidUsingWriteHost', '', Justification = '  '", "'PSAvoidUsingWriteHost', '', Scope = 'Function'"]) {
      const lines = check(suppress(args));
      assert.equal(lines.length, 1, args);
      assert.match(lines[0] ?? "", /^2: A SuppressMessageAttribute must carry a non-empty Justification/, args);
    }
  });

  it("holds a second suppression to it when the first has a reason", () => {
    const source = suppress("'PSAvoidUsingWriteHost', '', Justification = 'why'") + suppress("'PSAvoidUsingEmptyCatchBlock', ''");
    assert.deepEqual(check(source).map((l) => l.split(":")[0]), ["6"]);
  });

  it("fails the whole script on a bare suppression in a linted file", { skip: hasAnalyzer ? false : "PSScriptAnalyzer is not installed" }, () => {
    tmp((repo) => {
      const git = (...a: string[]) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
      git("init", "-q");
      // The script's own list, so a file added to it later is stubbed here without this test changing.
      const listed = /\$Files = @\(([^)]*)\)/.exec(fs.readFileSync(SCRIPT, "utf8"))?.[1] ?? "";
      const files = [...listed.matchAll(/'([^']+\.ps1)'/g)].map((m) => m[1] ?? "");
      assert.ok(files.includes("scripts/kiosk/kiosk-windows.ps1"), `read the script's file list: ${files.join(", ")}`);
      for (const f of files) {
        fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
        fs.writeFileSync(path.join(repo, f), "# stub\n");
      }
      fs.writeFileSync(path.join(repo, "scripts/kiosk/kiosk-windows.ps1"), suppress("'PSAvoidUsingWriteHost', ''"));
      fs.copyFileSync(SCRIPT, path.join(repo, "scripts", "lint-powershell.ps1"));
      git("add", "scripts");
      const r = spawnSync("pwsh", ["-NoProfile", "-File", "scripts/lint-powershell.ps1"], { cwd: repo, encoding: "utf8" });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stdout, /kiosk-windows\.ps1:2 \[Error\] SuppressionNeedsJustification/);
    });
  });
});
