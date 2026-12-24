// installer-untried.test.ts — a one-line install's update that could not read or download
// changes nothing, and says so: its result carries "untried", and the app tries the release
// again at its next scheduled time (Updater.autoApplyRefusal). A checksum that was read and
// does not match is a real failure, and holds the release.
//
// install.sh runs whole, in swap mode (as the app runs it), with its install root, data
// folder and result file in a folder this test made. Every command it could reach that
// talks to the network or a service is a stand-in: curl first on PATH, answering from what
// the row asks, and behind it a folder of refusing fakes (launchctl, brew, systemctl, sudo,
// tar) before the system's own tools. The rows end before anything is unpacked, so no
// server is started, signalled or asked anything.
//
// install.ps1 cannot run whole off Windows: its first check asks Windows whether it runs
// as Administrator. So its own text is run from the top through its functions, and then
// from "Which release" up to "Unpack beside the current release": the admin and
// architecture checks (local, never untried) are the only lines left out. Invoke-WebRequest
// and Invoke-RestMethod are stand-in functions, which PowerShell calls before the cmdlets.
// Skipped where pwsh is missing, unless UPDATE_REQUIRE_PWSH=1 says it must be there.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "installer-untried-"));
// Nothing the rows start outlives them (each run is synchronous), so the stand-ins go last.
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8" }).status === 0;
const pwshRequired = process.env.UPDATE_REQUIRE_PWSH === "1";

/** What a row makes GitHub do. */
type Row = "download-fails" | "release-read-fails" | "no-checksum" | "mismatch" | "list-read-fails";

const TAG = "v9.9.9";
const ARCHIVE_BYTES = "not a real archive, only bytes to hash\n";
const GOOD = createHash("sha256").update(ARCHIVE_BYTES).digest("hex");

const REFUSING = path.join(SCRATCH, "refusing");
fs.mkdirSync(REFUSING, { recursive: true });
for (const tool of ["launchctl", "brew", "systemctl", "sudo", "tar", "git"]) {
  fs.writeFileSync(path.join(REFUSING, tool), `#!/bin/sh\necho "refusing fake ${tool}: an installer under test reached it" >&2\nexit 97\n`, { mode: 0o755 });
}

/** The release JSON the API answers, pretty-printed as GitHub sends it. */
function releaseJson(archive: string, digest: string | null): string {
  return [
    "{",
    `  "tag_name": "${TAG}",`,
    '  "assets": [',
    "    {",
    `      "name": "${archive}",`,
    ...(digest ? [`      "digest": "sha256:${digest}",`] : []),
    '      "size": 1',
    "    }",
    "  ]",
    "}",
    "",
  ].join("\n");
}

/** A stand-in curl: the archive download writes ARCHIVE_BYTES (or fails), the release read
 *  prints the release JSON (or fails), as the row says. Anything else it is asked fails. */
function stubCurl(dir: string, row: Row, archive: string): string {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const json = path.join(dir, "release.json");
  fs.writeFileSync(json, releaseJson(archive, row === "no-checksum" ? null : row === "mismatch" ? "0".repeat(64) : GOOD));
  const bytes = path.join(dir, "archive-bytes");
  fs.writeFileSync(bytes, ARCHIVE_BYTES);
  fs.writeFileSync(
    path.join(bin, "curl"),
    [
      "#!/bin/sh",
      'out=""; url=""',
      'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; -H|--retry|--max-time|--connect-timeout) shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac; done',
      `echo "$url" >> "${path.join(dir, "curl-calls")}"`,
      'case "$url" in',
      `  */releases/download/*) [ "${row}" = download-fails ] && { echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; }; cp "${bytes}" "$out" ;;`,
      `  *api.github.com/*/releases/tags/*) [ "${row}" = release-read-fails ] && { echo "curl: (6) Could not resolve host: api.github.com" >&2; exit 6; }; cat "${json}" ;;`,
      // With no release pinned, the newest is read from the release list first.
      '  *api.github.com/*/releases/latest) echo "curl: (6) Could not resolve host: api.github.com" >&2; exit 6 ;;',
      '  *) echo "stand-in curl: not answering $url" >&2; exit 96 ;;',
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return bin;
}

interface Ran {
  status: number | null;
  result: { ok?: boolean; log?: string; untried?: boolean } | null;
  out: string;
}

function platformOf(): string {
  const os_ = process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  return `${os_}-${arch}`;
}

function runInstallSh(row: Row): Ran {
  const dir = fs.mkdtempSync(path.join(SCRATCH, "sh-"));
  const prefix = path.join(dir, "prefix");
  fs.mkdirSync(prefix);
  const archive = `stage-utility-${TAG.slice(1)}-${platformOf()}.tar.gz`;
  const bin = stubCurl(dir, row, archive);
  const env = {
    HOME: dir,
    PATH: [bin, REFUSING, "/usr/bin", "/bin"].join(path.delimiter),
    STAGE_UPDATE_MODE: "swap",
    STAGE_PREFIX: prefix,
    STAGE_DATA: path.join(dir, "data"),
    STAGE_TRACK: "main",
    STAGE_VERSION: row === "list-read-fails" ? "" : TAG,
    STAGE_PORT: "8819",
    STAGE_UPDATE_DEFER_RESTART: "1",
    STAGE_UPDATE_RESULT: path.join(dir, "result.json"),
    STAGE_UPDATE_PROGRESS: path.join(dir, "progress.json"),
    STAGE_UPDATE_LIVE_LOG: path.join(dir, "live.log"),
    STAGE_UPDATE_LOG: path.join(dir, "update.log"),
    STAGE_UPDATE_RESTART_PENDING: path.join(dir, "restart-pending"),
  };
  // Refuse to run if a real launchctl or brew is what the script would find.
  const found = spawnSync("/bin/sh", ["-c", "command -v launchctl; command -v brew; command -v curl"], { env, encoding: "utf8" }).stdout.trim().split("\n");
  assert.deepEqual(found, [path.join(REFUSING, "launchctl"), path.join(REFUSING, "brew"), path.join(bin, "curl")], "a real launchctl, brew or curl is reachable");
  const r = spawnSync("/bin/bash", [path.join(ROOT, "install.sh")], { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
  const file = path.join(dir, "result.json");
  assert.deepEqual(fs.readdirSync(prefix), [], "the install root was changed");
  return { status: r.status, result: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null, out: `${r.stdout}${r.stderr}` };
}

/** install.ps1's own text, from the top through its functions, then "Which release" up to
 *  "Unpack beside the current release" (see the head of this file). */
function installPs1Region(): string {
  const text = fs.readFileSync(path.join(ROOT, "install.ps1"), "utf8");
  const at = (marker: string) => {
    const i = text.indexOf(marker);
    assert.ok(i >= 0, `install.ps1 has no ${JSON.stringify(marker)}`);
    return i;
  };
  const head = text.slice(0, at("# Administrator is required"));
  const body = text.slice(at("# ── Which release"), at("  # ── Unpack beside the current release"));
  return `${head}\n$platform = "win-x64"\n${body}\n} finally { Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue }\n"REACHED THE UNPACK"\n`;
}

function runInstallPs1(row: Row): Ran {
  const dir = fs.mkdtempSync(path.join(SCRATCH, "ps-"));
  const archive = `stage-utility-${TAG.slice(1)}-win-x64.tar.gz`;
  const json = path.join(dir, "release.json");
  fs.writeFileSync(json, releaseJson(archive, row === "no-checksum" ? null : row === "mismatch" ? "0".repeat(64) : GOOD));
  const stubs = [
    "function Invoke-WebRequest { param([Parameter(Position = 0)] $Uri, $OutFile, [switch] $UseBasicParsing, $TimeoutSec, $MaximumRedirection)",
    `  if ("${row}" -eq "download-fails") { throw "Response status code does not indicate success: 404 (Not Found)." }`,
    // The script names Windows paths ("$work\\$archive"); PowerShell reads them with / off Windows.
    "  $OutFile = $OutFile -replace '\\\\', '/'",
    `  [IO.File]::WriteAllText($OutFile, ${JSON.stringify(ARCHIVE_BYTES).replace(/\\n/g, "`n")})`,
    "}",
    "function Invoke-RestMethod { param([Parameter(Position = 0)] $Uri, $Headers)",
    `  if ("${row}" -eq "release-read-fails" -or "${row}" -eq "list-read-fails") { throw "No such host is known. (api.github.com:443)" }`,
    `  Get-Content -Raw ${JSON.stringify(json)} | ConvertFrom-Json`,
    "}",
  ].join("\n");
  const script = path.join(dir, "region.ps1");
  fs.writeFileSync(script, `${stubs}\n${installPs1Region()}`);
  const env = {
    HOME: dir,
    TEMP: dir,
    PATH: [REFUSING, "/usr/bin", "/bin", path.dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin"].join(path.delimiter),
    STAGE_UPDATE_MODE: "swap",
    STAGE_PREFIX: path.join(dir, "prefix"),
    STAGE_DATA: path.join(dir, "data"),
    STAGE_TRACK: "main",
    STAGE_VERSION: row === "list-read-fails" ? "" : TAG,
    STAGE_UPDATE_RESULT: path.join(dir, "result.json"),
    STAGE_UPDATE_LIVE_LOG: path.join(dir, "live.log"),
    STAGE_UPDATE_LOG: path.join(dir, "update.log"),
  };
  const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", script], { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
  const file = path.join(dir, "result.json");
  assert.ok(!fs.existsSync(path.join(dir, "prefix")), "the install root was changed");
  return { status: r.status, result: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null, out: `${r.stdout}${r.stderr}` };
}

// One verdict per row, the same for both installers (docs/ops/updates-and-logs.md).
const ROWS: [Row, string, RegExp, boolean][] = [
  ["download-fails", "the archive download fails", /No build for .* in v9\.9\.9/, true],
  ["list-read-fails", "the release list read fails (no release pinned)", /Could not read the main releases/, true],
  ["mismatch", "a checksum read and not matching", /Checksum mismatch/, false],
  ["no-checksum", "the release lists no checksum for the archive", /publishes no checksum/, true],
  ["release-read-fails", "the release read for the checksum fails", /Could not read release v9\.9\.9 to verify the download/, true],
];

const RUNNERS: [string, (row: Row) => Ran, boolean | string][] = [
  ["install.sh", runInstallSh, process.platform === "win32" ? "install.sh runs on Linux and macOS" : true],
  ["install.ps1", runInstallPs1, pwsh || pwshRequired ? true : "pwsh is not installed (CI requires it)"],
];

for (const [name, run, available] of RUNNERS) {
  describe(`${name}: a run that could not read or download is untried`, { skip: available === true ? false : String(available) }, () => {
    for (const [row, label, says, untried] of ROWS) {
      test(`${label}: ${untried ? "untried" : "a real failure, not untried"}, exit status 1`, () => {
        const r = run(row);
        assert.equal(r.status, 1, r.out);
        assert.ok(r.result, `no result was written: ${r.out}`);
        assert.equal(r.result.ok, false);
        assert.match(r.result.log ?? "", says);
        assert.equal(r.result.untried === true, untried, `untried: ${JSON.stringify(r.result)}`);
      });
    }
  });
}
