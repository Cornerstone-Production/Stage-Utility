// Fetch the installer at update time so the newest installer performs the upgrade.
//
// Downloaded to a file and then run, never piped: `curl | bash` exits with bash's
// status, so a download that failed ran an empty script, exited 0 and wrote no
// result, and the updater waited out its ten-minute stall with no cause. A failed
// or empty download writes the result itself, with curl's own error as the reason,
// and an `[update]` line to the live log that /log tails.

import { GITHUB_RAW } from "../github-repo.js";
import { writeResult } from "./homebrew-strategy.js";
import type { InstallKind } from "./install-kind.js";
import type { ApplyOptions, SpawnPlan, UpdateStrategy } from "./strategy.js";

/** Fetch the installer from the selected track's branch. */
export function installerUrl(track: string, platform: NodeJS.Platform): string {
  const branch = track === "beta" ? "beta" : "main";
  const file = platform === "win32" ? "install.ps1" : "install.sh";
  return `${GITHUB_RAW}/${branch}/${file}`;
}

/** How long the installer download may take. It is tens of KB, so these are generous. */
const CONNECT_TIMEOUT_S = 20;
const DOWNLOAD_TIMEOUT_S = 120;

/**
 * bash: download `url` to a temp file, refuse a failed or empty download in
 * words, then run it. One line, since the updater logs the command it spawns.
 */
function bashScript(url: string): string {
  // The reason is made one line of printable text and JSON-escaped: it goes into
  // the result file and the live log.
  const fail = [
    String.raw`reason=$(printf '%s' "$1" | LC_ALL=C tr -c '[:print:]' ' ' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')`,
    String.raw`if [ -n "$STAGE_UPDATE_LIVE_LOG" ]; then printf '[update] %s\n' "$reason" >> "$STAGE_UPDATE_LIVE_LOG"; fi`,
    // Every failure here comes before the installer runs: nothing was tried against the release.
    writeResult(false, "$reason", true),
    `exit 1`,
  ];
  return [
    // The token the installer asks the server to stop with goes to the installer
    // alone: out of this shell's environment before curl runs, back for that one command.
    `exit_token="\${STAGE_UPDATE_EXIT_TOKEN:-}"; unset STAGE_UPDATE_EXIT_TOKEN`,
    `fail() { ${fail.join("; ")}; }`,
    `installer=$(mktemp) || fail "could not make a temporary file for the installer"`,
    `trap 'rm -f "$installer"' EXIT`,
    `curl_error=$(curl -fsSL --connect-timeout ${CONNECT_TIMEOUT_S} --max-time ${DOWNLOAD_TIMEOUT_S} -o "$installer" '${url}' 2>&1) || fail "could not download the installer from ${url}: $curl_error"`,
    `[ -s "$installer" ] || fail "the installer downloaded from ${url} is empty"`,
    `STAGE_UPDATE_EXIT_TOKEN="$exit_token" bash "$installer"`,
  ].join("; ");
}

/**
 * PowerShell: the same, with Invoke-RestMethod. No double quote anywhere: Node
 * quotes a Windows argument with `\"`, which powershell.exe 5.1 does not read
 * back reliably, so strings are single-quoted and joined with `+`. The result is
 * written without a BOM, which JSON.parse refuses.
 */
function powershellScript(url: string): string {
  const fail = [
    String.raw`$reason = $reason -replace '[\x00-\x1f]', ' '`,
    `if ($env:STAGE_UPDATE_LIVE_LOG) { Add-Content -LiteralPath $env:STAGE_UPDATE_LIVE_LOG -Value ('[update] ' + $reason) }`,
    `if ($env:STAGE_UPDATE_RESULT) { $json = [ordered]@{ ok = $false; finishedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'); log = $reason; untried = $true } | ConvertTo-Json -Compress; [IO.File]::WriteAllText($env:STAGE_UPDATE_RESULT, $json) }`,
    `exit 1`,
  ];
  return [
    `function Fail-Update([string]$reason) { ${fail.join("; ")} }`,
    `try { $installer = Invoke-RestMethod -Uri '${url}' -TimeoutSec ${DOWNLOAD_TIMEOUT_S} -ErrorAction Stop } catch { Fail-Update ('could not download the installer from ${url}: ' + $_.Exception.Message) }`,
    `if (-not $installer) { Fail-Update 'the installer downloaded from ${url} is empty' }`,
    `Invoke-Expression $installer`,
  ].join("; ");
}

export class TarballStrategy implements UpdateStrategy {
  readonly kind: InstallKind = "tarball";
  readonly asksToStop = true;
  readonly canDeferRestart = true;

  constructor(private readonly platform: NodeJS.Platform) {}

  canApply(): { ok: true } | { ok: false; reason: string } {
    return { ok: true };
  }

  plan(o: ApplyOptions): SpawnPlan {
    const env = {
      ...o.env,
      STAGE_TRACK: o.track,
      // Swap mode keeps the server serving and avoids stopping its systemd unit.
      STAGE_UPDATE_MODE: "swap",
      ...(o.version ? { STAGE_VERSION: o.version } : {}),
    };

    // Run outside the install root because the installer replaces it.
    if (this.platform === "win32") {
      return {
        command: "powershell.exe",
        args: [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          powershellScript(installerUrl(o.track, "win32")),
        ],
        env,
        cwd: "C:\\",
      };
    }
    return {
      command: "bash",
      args: ["-c", bashScript(installerUrl(o.track, this.platform))],
      env,
      cwd: "/",
    };
  }
}
