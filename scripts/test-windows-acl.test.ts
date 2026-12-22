// The parts of scripts/test-windows-acl.ps1 that need no Windows PC.
//
// That script runs only on a Windows runner (.github/workflows/kiosk-windows.yml),
// and its mutations only when somebody runs them, so a mutation whose pattern no
// longer matches the guard it cuts, or a case another one needs that -Only leaves
// out, would go unnoticed until then. Its $Mutations and $Needs tables and its
// Expand-Case function are lifted out by the PowerShell parser and checked here,
// against the scripts the mutations cut and the cases the script holds. Whether a
// mutation's cases really fail is for the Windows runner to show.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "test-windows-acl.ps1");
const hasPwsh = spawnSync("sh", ["-c", "command -v pwsh"]).status === 0;

/** Runs `body` in pwsh with $Mutations, $Needs and Expand-Case defined as the script defines them. */
function withTables(body: string): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acl-tables-"));
  const file = path.join(dir, "probe.ps1");
  fs.writeFileSync(file, [
    "$ErrorActionPreference = 'Stop'",
    "$t = $null; $e = $null",
    "$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:SCRIPT, [ref]$t, [ref]$e)",
    "if ($e.Count) { throw 'test-windows-acl.ps1 does not parse' }",
    "foreach ($name in 'Mutations', 'Needs') {",
    "  $a = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq ('$' + $name) }, $true)",
    "  if (-not $a) { throw \"no $name table\" }",
    "  Invoke-Expression $a.Extent.Text",
    "}",
    "$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Expand-Case' }, $true)",
    "if (-not $fn) { throw 'no Expand-Case' }",
    "Invoke-Expression $fn.Extent.Text",
    body,
  ].join("\n"));
  const r = spawnSync("pwsh", ["-NoProfile", "-File", file], {
    encoding: "utf8",
    env: {
      ...process.env,
      SCRIPT,
      T_installer: path.join(HERE, "kiosk", "install-windows.ps1"),
      T_updater: path.join(HERE, "kiosk", "kiosk-update-windows.ps1"),
      T_launcher: path.join(HERE, "kiosk", "kiosk-windows.ps1"),
    },
  });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
}

/** The letters of the cases the script runs, in the order it runs them. */
const CASES = [...fs.readFileSync(SCRIPT, "utf8").matchAll(/^ {2}Invoke-Case '([A-Z])\. /gm)].map((m) => m[1]);

describe("scripts/test-windows-acl.ps1, off Windows", { skip: !hasPwsh && "pwsh is not installed" }, () => {
  it("holds each case once", () => {
    assert.equal(CASES.length, new Set(CASES).size, CASES.join(""));
  });

  // Each mutation: its name, the file it cuts, how many places its pattern cuts
  // there, and the cases that must fail without them. A pattern that stops
  // matching, or starts matching somewhere new, shows here first.
  it("cuts exactly what it says from its file with every mutation", () => {
    const got = withTables(
      "foreach ($k in ($Mutations.Keys | Sort-Object)) { $m = $Mutations[$k]; " +
        "$text = [IO.File]::ReadAllText([Environment]::GetEnvironmentVariable('T_' + $m[0])); " +
        "'{0} {1} {2} {3}' -f $k, $m[0], [regex]::Matches($text, $m[1]).Count, (@($m[2..($m.Count - 1)]) -join ',') }",
    );
    assert.deepEqual(got, [
      "no-appeared-check installer 1 O",
      "no-aside-lock installer 1 C,F,P",
      "no-child-owner-check installer 1 U",
      "no-dacl-restore installer 1 C,F,P",
      "no-link-check installer 2 N",
      "no-link-flag installer 2 N",
      "no-owner-check installer 1 Q",
      "no-redirect-refusal installer 3 W",
      "no-server-owner-check launcher 1 J",
      "no-setowner-link-flag installer 1 N",
      "no-state-lock installer 1 M",
      "no-task-enable installer 1 N,R,S",
      "no-updater-child-owner updater 1 V",
    ]);
  });

  it("has a runner in the workflow's mutations job for every mutation, and no other", () => {
    const workflow = fs.readFileSync(path.join(HERE, "..", ".github", "workflows", "kiosk-windows.yml"), "utf8");
    const matrix = /^ {8}mutation:\n((?: {10}- .*\n)+)/m.exec(workflow)?.[1];
    assert.ok(matrix, "kiosk-windows.yml has no mutation matrix");
    const listed = matrix.split("\n").map((l) => l.replace(/^ {10}- /, "").trim()).filter(Boolean);
    assert.deepEqual(listed, withTables("$Mutations.Keys | Sort-Object"));
  });

  it("names only cases it has, in its mutations and its dependencies", () => {
    const named = withTables(
      "$Mutations.Values | ForEach-Object { $_[2..($_.Count - 1)] }; $Needs.Keys; $Needs.Values | ForEach-Object { $_ }",
    );
    assert.deepEqual(named.filter((c) => !CASES.includes(c)), []);
  });

  it("runs every case a case needs before it", () => {
    const pairs = withTables("foreach ($k in $Needs.Keys) { foreach ($n in $Needs[$k]) { \"$n $k\" } }");
    for (const pair of pairs) {
      const [need, of] = pair.split(" ");
      assert.ok(CASES.indexOf(need) < CASES.indexOf(of), `${need} runs after ${of}, which needs it`);
    }
  });

  it("brings with -Only every case the named ones need, and only those", () => {
    const got = withTables(
      "foreach ($only in @(@('I'), @('G'), @('U'), @('B'), @('F', 'N'))) { ($only -join '') + ' ' + (@(Expand-Case $only $Needs) -join '') }",
    );
    assert.deepEqual(got, ["I CDEFI", "G CG", "U UV", "B B", "FN CDEFN"]);
  });
});
