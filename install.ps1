# Stage Utility installer — Windows.
#
#   irm https://raw.githubusercontent.com/Cornerstone-Production/Stage-Utility/main/install.ps1 | iex
#
# Downloads the release archive, verifies it against the published checksums, and
# registers a startup task that keeps it running. Nothing is built here and no
# toolchain is needed: the archive carries its own Node runtime.
#
# Options (environment):
#   STAGE_TRACK    main | beta          which release line to follow (default: main)
#   STAGE_VERSION  v1.9.2               pin an exact release
#   STAGE_PREFIX   C:\Program Files\…   where to install
#   STAGE_DATA     C:\ProgramData\…     where config and history live
#   STAGE_PORT     8788                 the port to serve on

$ErrorActionPreference = "Stop"

# Take the token the server made for this update (main/services/update/exit-for-update.ts)
# out of the environment, into a script variable, so nothing this script starts
# inherits it. Called first thing, before anything is started.
function Read-ExitToken {
  $script:ExitToken = $env:STAGE_UPDATE_EXIT_TOKEN
  Remove-Item Env:STAGE_UPDATE_EXIT_TOKEN -ErrorAction SilentlyContinue
}
Read-ExitToken


# Also spelled in main/services/github-repo.ts and the other installers.
$repo    = if ($env:STAGE_REPO)   { $env:STAGE_REPO }   else { "Cornerstone-Production/Stage-Utility" }
$track   = if ($env:STAGE_TRACK)  { $env:STAGE_TRACK }  else { "main" }
$port    = if ($env:STAGE_PORT)   { $env:STAGE_PORT }   else { "8788" }
$prefix  = if ($env:STAGE_PREFIX) { $env:STAGE_PREFIX } else { "$env:ProgramFiles\Stage Utility" }
$data    = if ($env:STAGE_DATA)   { $env:STAGE_DATA }   else { "$env:ProgramData\stage-utility" }
$taskName = "StageUtility"

function Say  ($m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Fail ($m) { Write-Host "error $m" -ForegroundColor Red; Log "FAILED: $m"; Write-UpdateResult $false $m; exit 1 }
# A read or download that failed before anything was changed: the release was not tried,
# and the app tries it again at its next scheduled time ("untried" in the result).
function Fail-Untried ($m) { Write-Host "error $m" -ForegroundColor Red; Log "FAILED: $m"; Write-UpdateResult $false $m -Untried; exit 1 }

# The Video relay's audio conversion needs the system's own ffmpeg. Best effort,
# like install.sh: whatever happens here the install carries on, since video works
# without it and Advanced says whether the server found one.
function Install-Ffmpeg {
  if (Get-Command ffmpeg -ErrorAction SilentlyContinue) {
    Log "ffmpeg is already installed."
    return
  }
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Host "warn: winget was not found, so ffmpeg was not installed. Audio conversion needs it; video works without it."
    return
  }
  Say "Installing ffmpeg (winget)"
  # winget reports progress on stderr. Under "Stop", Windows PowerShell 5.1 turns
  # each such line into a terminating error, so the outcome is judged by exit code.
  $ErrorActionPreference = "Continue"
  try {
    $out = winget install --id Gyan.FFmpeg -e --accept-package-agreements --accept-source-agreements 2>&1 | Out-String
    $code = $LASTEXITCODE
    if ($code -eq 0) {
      Log "ffmpeg installed. If the server does not find it, set its path in Settings -> Advanced."
    } else {
      Write-Host "warn: could not install ffmpeg (winget exit $code). Audio conversion needs it; video works without it."
      Log ("winget ffmpeg output: " + $out.Trim())
    }
  } catch {
    Write-Host "warn: could not install ffmpeg: $($_.Exception.Message). Audio conversion needs it; video works without it."
  }
}

# ── Update protocol (optional) ────────────────────────────────────────────────
# Mirrors install.sh. When the app drives this script it passes these paths and
# polls them to narrate the update; run by hand, both are unset and these are
# no-ops. The format matches scripts/update.sh, which is why driving the
# installer from the app needs no UI change.
function Write-UpdateProgress ($Step) {
  if (-not $env:STAGE_UPDATE_PROGRESS) { return }
  $at = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  # No byte-order mark (5.1's -Encoding utf8 writes one; the server's JSON.parse rejects it).
  [IO.File]::WriteAllText($env:STAGE_UPDATE_PROGRESS, "{`"step`":`"$Step`",`"at`":`"$at`"}", (New-Object System.Text.UTF8Encoding $false))
}
# Error text goes into a JSON string, and these messages are multi-line and
# contain quotes. Left raw they produce a file JSON.parse rejects - and the
# result file is what tells the UI an update is over, so an unparseable one puts
# it back to waiting forever on a run that has already failed.
function ConvertTo-JsonString ($Text) {
  if (-not $Text) { return "" }
  ($Text -replace '\\', '\\\\' -replace '"', '\"') -replace '[\r\n\t]', ' '
}
# Field names are a contract with updater.ts readResult(), which reads
# {ok,finishedAt,log}. This wrote {ok,error,at}; the poller compares
# Date.parse(finishedAt) against the apply start, NaN fails that test, and every
# result written here was discarded — a failure that had already named its cause
# surfaced as the watchdog's 10-minute "stopped responding".
function Write-UpdateResult ($Ok, $ErrorText, [switch]$Untried) {
  if (-not $env:STAGE_UPDATE_RESULT) { return }
  $finishedAt = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  $b = if ($Ok) { "true" } else { "false" }
  $e = ConvertTo-JsonString $ErrorText
  $u = if ($Untried) { ",`"untried`":true" } else { "" }
  [IO.File]::WriteAllText($env:STAGE_UPDATE_RESULT, "{`"ok`":$b,`"finishedAt`":`"$finishedAt`",`"log`":`"$e`"$u}", (New-Object System.Text.UTF8Encoding $false))
}

# ── Where this script's output goes ───────────────────────────────────────────
# The app spawns the installer detached with stdio ignored, so anything printed
# here is thrown away unless it is written to a file. That is the difference
# between "the update failed" and knowing which step failed and why.
#
# STAGE_UPDATE_LIVE_LOG is tailed into /log while the update runs;
# STAGE_UPDATE_LOG is the persistent record that survives the restart.
$script:LogTargets = @()
if ($env:STAGE_UPDATE_LIVE_LOG) { $script:LogTargets += $env:STAGE_UPDATE_LIVE_LOG }
if ($env:STAGE_UPDATE_LOG)      { $script:LogTargets += $env:STAGE_UPDATE_LOG }

# Ask the running server whether it may restart now: its update lock holds a
# restart while a service is live, a recorder is open, or the service state is
# not yet known. An update script can finish long after it started, so only an
# answer at the restart counts. Only a refused connection means the server is
# down, with nothing to interrupt. A server that is slow or busy, or any other
# failure to ask, holds the restart while the server's process still runs; once
# that process is gone, the restart goes ahead. Refused is told by the socket
# error inside the exception, which Windows PowerShell 5.1 (WebException) and
# PowerShell 7 (HttpRequestException) both carry. Only a 2xx answer whose
# mayRestart is true (JSON: spacing does not matter, case does: -cmatch) restarts;
# any other answer, an error status included, holds whatever the pid.
# The same function is in scripts/update.ps1 and install.ps1, and its bash twin in
# update.sh and install.sh; scripts/update-scripts.test.ts runs all four on the same
# answers. Returns @(restart?, what it decided).
function Ask-MayRestart {
  if (-not $env:STAGE_UPDATE_SERVER_URL) { return @($true, "") }
  $why = $null
  try {
    $r = Invoke-WebRequest -Uri "$($env:STAGE_UPDATE_SERVER_URL)/api/update/may-restart" -TimeoutSec 10 -MaximumRedirection 0 -UseBasicParsing -ErrorAction Stop
    if ($r.Content -cmatch '"mayRestart"\s*:\s*true') { return @($true, "") }
    $answer = [string]$r.Content
  } catch {
    $e = $_.Exception
    if ($e.Response) {
      $answer = "HTTP $([int]$e.Response.StatusCode)"
    } else {
      for ($x = $e; $x; $x = $x.InnerException) {
        if ($x -is [System.Net.Sockets.SocketException] -and $x.SocketErrorCode -eq [System.Net.Sockets.SocketError]::ConnectionRefused) {
          return @($true, "the server refused the may-restart question: it is down, so there is nothing to interrupt; restarting")
        }
      }
      $why = $e.Message
    }
  }
  if ($null -eq $why) {
    if ($answer.Length -gt 300) { $answer = $answer.Substring(0, 300) }
    return @($false, "restart held: the server says a service is under way ($answer); the new build is installed and waits for a restart from Settings")
  }
  $serverPid = $env:STAGE_UPDATE_SERVER_PID
  if (-not $serverPid) {
    return @($false, "restart held: the server did not answer whether it may restart ($why) and no server pid was given, so a service may be under way; the new build is installed and waits for a restart from Settings")
  }
  if (Get-Process -Id ([int]$serverPid) -ErrorAction SilentlyContinue) {
    return @($false, "restart held: the server did not answer whether it may restart ($why) but its process (pid $serverPid) is still running, so a service may be under way; the new build is installed and waits for a restart from Settings")
  }
  return @($true, "could not ask the server whether it may restart ($why) and its process (pid $serverPid) has exited; restarting, since nothing is running to interrupt")
}

# The server's process name and start time. A pid alone does not name it for long:
# an update can run for an hour, and a server that exits meanwhile frees its number
# for any other process. Read as the script starts, while the server that spawned it
# runs, and again just before it is stopped. $null when no such process runs.
function Get-ServerIdentity {
  $id = 0
  if (-not [int]::TryParse([string]$env:STAGE_UPDATE_SERVER_PID, [ref]$id)) { return $null }
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (-not $p) { return $null }
  try { return [pscustomobject]@{ Name = $p.ProcessName; Started = $p.StartTime.ToUniversalTime() } } catch { return $null }
}

# Ask the server to stop for its restart (POST /api/update/exit-for-update, on the
# loopback address, with this update's token in a header), so it leaves through its
# way out and writes what it holds. Returns @("asked", "") only for a 2xx whose JSON
# says exiting is true; @("held", why) for a 409 whose reason is restart-held;
# @("unasked", why) for anything else: a 409 for no update running, a 404 from a server
# too old to have the route.
function Request-ServerExit {
  if (-not $script:ExitToken -or -not $env:STAGE_UPDATE_SERVER_URL -or -not $env:STAGE_UPDATE_EXIT_WAIT_SEC) {
    return @("unasked", "this server gave the update no way to ask it to stop")
  }
  try {
    $r = Invoke-WebRequest -Method Post -Uri "$($env:STAGE_UPDATE_SERVER_URL)/api/update/exit-for-update" -Headers @{ "X-Stage-Update-Token" = $script:ExitToken } -TimeoutSec 10 -MaximumRedirection 0 -UseBasicParsing -ErrorAction Stop
    if ([string]$r.Content -cmatch '"exiting"\s*:\s*true') { return @("asked", "") }
    return @("unasked", "the server answered the request to stop without agreeing (HTTP $([int]$r.StatusCode))")
  } catch {
    $e = $_.Exception
    if ($e.Response) {
      $code = [int]$e.Response.StatusCode
      if ($code -eq 409) {
        # Two refusals share the status; the body's reason tells them apart (exit-for-update.ts).
        if ([string]$_.ErrorDetails.Message -cmatch '"reason"\s*:\s*"restart-held"') { return @("held", "restart held: the server would not stop for the update while a restart is held (HTTP 409)") }
        return @("unasked", "the server says it is not running this update (HTTP 409)")
      }
      if ($code -eq 404) { return @("unasked", "the server is too old to be asked to stop (HTTP 404)") }
      return @("unasked", "the server refused the request to stop (HTTP $code)")
    }
    return @("unasked", "the server did not answer the request to stop ($($e.Message))")
  }
}

# Stop the server for its restart, only while its pid still names the process this
# update started beside ($script:ServerId, read by Get-ServerIdentity when the script
# started). One that could not be read then is not stopped either. It is asked first
# (Request-ServerExit) and given STAGE_UPDATE_EXIT_WAIT_SEC (the server's
# EXIT_WAIT_SEC, main/services/exit-bound.ts, handed over by the updater) to exit; only
# one still running then is forced. One that could not be asked is forced at once:
# Windows has no signal that lets it leave by its own way out. A restart the server
# holds (409), and whatever is not stopped, leaves the restart pending, so a server
# still running offers it in Settings rather than waiting on a restart that is not
# coming. Write-StopNote, which each script defines, says it is waiting before it
# does. The start time is compared to the second: off Windows, .NET works it out from
# the time since boot, so two reads of one process can differ by a fraction. The same
# functions are in scripts/update.ps1 and install.ps1, and their bash twins in
# update.sh and install.sh; scripts/update-scripts.test.ts holds each pair to the
# same text and runs all four. Returns @(stopped?, what happened or why not), saying
# so when the marker could not be written.
function Stop-Server {
  $serverPid = $env:STAGE_UPDATE_SERVER_PID
  $was = $script:ServerId
  $now = Get-ServerIdentity
  if (-not $was) {
    $why = "restart held: the server's process (pid $serverPid) could not be identified when this update started, so it is not signalled"
  } elseif (-not $now -or $now.Name -ne $was.Name -or [Math]::Abs(($now.Started - $was.Started).TotalSeconds) -ge 1) {
    $why = "not signalling pid $serverPid, which is no longer the server this update started beside: that process has exited, and the number may now be another process's"
  } else {
    $asked = Request-ServerExit
    if ($asked[0] -eq "held") {
      $why = $asked[1]
    } elseif ($asked[0] -eq "asked") {
      $wait = [int]$env:STAGE_UPDATE_EXIT_WAIT_SEC
      Write-StopNote "asked the server (pid $serverPid) to stop for the restart; waiting up to $wait s for it to exit"
      $clock = [Diagnostics.Stopwatch]::StartNew()
      Wait-Process -Id ([int]$serverPid) -Timeout $wait -ErrorAction SilentlyContinue
      if (-not (Get-Process -Id ([int]$serverPid) -ErrorAction SilentlyContinue)) {
        return @($true, "the server (pid $serverPid) exited within $([Math]::Ceiling($clock.Elapsed.TotalSeconds)) s of being asked to stop")
      }
      # Read again just before the force: in the wait the server may have gone and its
      # number passed to another process.
      $again = Get-ServerIdentity
      if (-not $again -or $again.Name -ne $was.Name -or [Math]::Abs(($again.Started - $was.Started).TotalSeconds) -ge 1) {
        return @($true, "the server (pid $serverPid) was asked to stop, and $wait s later that pid is not the server this update started beside; not forcing it")
      }
      Stop-Process -Id ([int]$serverPid) -Force -ErrorAction SilentlyContinue
      return @($true, "the server (pid $serverPid) was still running $wait s after it was asked to stop; forced it to stop, and anything it had not written is lost")
    } else {
      Stop-Process -Id ([int]$serverPid) -Force -ErrorAction SilentlyContinue
      return @($true, "$($asked[1]); forced it to stop at once, and anything it had not written is lost")
    }
  }
  $pending = "the new build is installed and waits for a restart from Settings"
  if ($env:STAGE_UPDATE_RESTART_PENDING) {
    try { (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ") | Set-Content -Path $env:STAGE_UPDATE_RESTART_PENDING -Encoding ascii -ErrorAction Stop } catch {
      $pending = "the new build is installed, but the restart-pending marker at $($env:STAGE_UPDATE_RESTART_PENDING) could not be written, so the app offers the restart in Settings only after a few minutes"
    }
  }
  return @($false, "$why; $pending")
}
# After Stop-Server has stopped the server, wait up to STAGE_UPDATE_COMEBACK_WAIT_SEC
# (COMEBACK_WAIT_SEC, main/services/exit-bound.ts, handed over by the updater) for a
# new one, and only if none comes, start the scheduled task. A new one is a server
# answering GET /api/version on the loopback address with a pid other than the old
# one's: the old process is confirmed gone and only one process can hold the port, so
# no answer can be the old one's. Waiting first means the task is never started beside
# an instance it started itself, whichever way Task Scheduler treats a clean exit.
# The same function is in scripts/update.ps1 and install.ps1. Returns @(ok?, what
# happened); not ok when the task could not be started, with the command to run.
function Confirm-ServerBack([string]$TaskName) {
  if (-not $env:STAGE_UPDATE_COMEBACK_WAIT_SEC -or -not $env:STAGE_UPDATE_SERVER_URL) { return @($true, "") }
  $old = [string]$env:STAGE_UPDATE_SERVER_PID
  $wait = [int]$env:STAGE_UPDATE_COMEBACK_WAIT_SEC
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while ($clock.Elapsed.TotalSeconds -lt $wait) {
    try {
      $r = Invoke-WebRequest -Uri "$($env:STAGE_UPDATE_SERVER_URL)/api/version" -TimeoutSec 2 -MaximumRedirection 0 -UseBasicParsing -ErrorAction Stop
      if ([string]$r.Content -match '"pid"\s*:\s*(\d+)' -and $Matches[1] -ne $old) {
        return @($true, "the server came back by itself (pid $($Matches[1])) within $([Math]::Ceiling($clock.Elapsed.TotalSeconds)) s of the old one stopping")
      }
    } catch {
      # Nothing answering yet is what this loop waits through; the outcome is said below.
      $null = $_
    }
    Start-Sleep -Milliseconds 500
  }
  try {
    Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    return @($true, "the server did not come back within $wait s; started the scheduled task $TaskName")
  } catch {
    return @($false, "the server did not come back within $wait s, and the scheduled task $TaskName could not be started: $($_.Exception.Message). Start it with: Start-ScheduledTask -TaskName $TaskName")
  }
}
$script:ServerId = Get-ServerIdentity

function Write-LogLine ($line) {
  Write-Host $line
  foreach ($t in $script:LogTargets) {
    try { Add-Content -Path $t -Value $line -Encoding utf8 -ErrorAction Stop } catch { }
  }
}
function Log ($m) { Write-LogLine ("[install {0}] {1}" -f (Get-Date).ToUniversalTime().ToString("HH:mm:ssZ"), $m) }
# An [update] line, which the server forwards to /log as an [updater] line, as it
# does scripts/update.ps1's. Log's [install] lines stay in update.log.
function Log-Update ($m) { Write-LogLine "[update] $m" }
# What Stop-Server says while it waits for the server to exit.
function Write-StopNote ($m) { Log-Update $m }

# Administrator is required to write under Program Files and register a task that
# runs at boot. Checked before anything is downloaded or written.
$isAdmin = ([Security.Principal.WindowsPrincipal] `
  [Security.Principal.WindowsIdentity]::GetCurrent()
).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Fail @"
Run this from an Administrator PowerShell — it installs a service.

  Right-click PowerShell -> Run as Administrator, then:
  irm https://raw.githubusercontent.com/$repo/main/install.ps1 | iex
"@
}

if ($env:PROCESSOR_ARCHITECTURE -notin @("AMD64", "x86")) {
  Fail "Only 64-bit Intel/AMD Windows is published (found $env:PROCESSOR_ARCHITECTURE)."
}
$platform = "win-x64"

# ── Which release ─────────────────────────────────────────────────────────────
if ($env:STAGE_VERSION) {
  $tag = "v" + ($env:STAGE_VERSION -replace '^v', '')
} else {
  Say "Finding the newest $track release"
  $headers = @{ "Accept" = "application/vnd.github+json"; "User-Agent" = "stage-utility-installer" }
  try {
    if ($track -eq "beta") {
      # beta takes prereleases and releases both; main takes only full releases.
      $release = (Invoke-RestMethod "https://api.github.com/repos/$repo/releases?per_page=20" -Headers $headers)[0]
    } else {
      $release = Invoke-RestMethod "https://api.github.com/repos/$repo/releases/latest" -Headers $headers
    }
  } catch { Fail-Untried "Could not read the $track releases: $($_.Exception.Message)" }
  $tag = $release.tag_name
}
if (-not $tag) { Fail-Untried "Could not determine a release to install." }

$version = $tag -replace '^v', ''
$archive = "stage-utility-$version-$platform.tar.gz"
$base    = "https://github.com/$repo/releases/download/$tag"

$mode = if ($env:STAGE_UPDATE_MODE) { $env:STAGE_UPDATE_MODE } else { "install" }
Log "mode=$mode track=$track tag=$tag platform=$platform"
Log "prefix=$prefix data=$data port=$port user=$env:USERNAME pid=$PID"
Log "archive=$archive"
Log "url=$base/$archive"
Say "Installing $tag for $platform"
Write-UpdateProgress "pull"

# ── Download and verify ───────────────────────────────────────────────────────
$work = Join-Path $env:TEMP ("stage-utility-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $work -Force | Out-Null
try {
  Log "downloading to $work\$archive"
  try { Invoke-WebRequest "$base/$archive" -OutFile "$work\$archive" -UseBasicParsing }
  catch { Fail-Untried "No build for $platform in $tag ($($_.Exception.Message)). Check that the release publishes $archive." }
  Log ("downloaded {0} bytes" -f (Get-Item "$work\$archive").Length)

  # The expected hash comes from the releases API, not from anything inside the
  # archive - a checksum shipped inside the file it describes proves nothing,
  # because whoever alters the file alters the checksum with it.
  if (-not $release) {
    $headers = @{ "Accept" = "application/vnd.github+json"; "User-Agent" = "stage-utility-installer" }
    try { $release = Invoke-RestMethod "https://api.github.com/repos/$repo/releases/tags/$tag" -Headers $headers }
    catch { Fail-Untried "Could not read release $tag to verify the download: $($_.Exception.Message)" }
  }

  Write-UpdateProgress "install"
  Say "Verifying"
  $asset = $release.assets | Where-Object { $_.name -eq $archive } | Select-Object -First 1
  if (-not $asset -or -not $asset.digest) {
    Fail-Untried "Release $tag publishes no checksum for $archive; refusing to install unverified."
  }
  $want = ($asset.digest -replace '^sha256:', '').ToLower()
  $got  = (Get-FileHash "$work\$archive" -Algorithm SHA256).Hash.ToLower()
  Log "checksum expected=$want"
  Log "checksum actual  =$got"
  if ($want -ne $got) {
    Fail "Checksum mismatch - the download does not match the published release. Nothing installed."
  }

  # ── Unpack beside the current release, then switch ──────────────────────────
  # The running install is untouched until the new one is complete, and the
  # previous release stays on disk.
  $releaseDir = Join-Path $prefix "releases\$version"
  Say "Unpacking to $releaseDir"
  if (Test-Path $releaseDir) { Remove-Item $releaseDir -Recurse -Force }
  New-Item -ItemType Directory -Path $releaseDir -Force | Out-Null
  # tar ships with Windows 10 1803 and later.
  Log "unpacking into $releaseDir"
  tar -xzf "$work\$archive" -C $releaseDir
  if ($LASTEXITCODE -ne 0) { Fail "Could not unpack $archive into $releaseDir (tar exit $LASTEXITCODE)." }
  Log ("unpacked {0} entries" -f (Get-ChildItem $releaseDir | Measure-Object).Count)
  if (-not (Test-Path (Join-Path $releaseDir "node.exe"))) {
    Fail "Archive is missing its runtime - refusing to switch to it."
  }

  New-Item -ItemType Directory -Path $data -Force | Out-Null

  # Record the track, in the same file the in-app updater writes. Mirrors
  # install.sh: without it the track is inferred from the version string, and
  # that inference flips silently once a beta box is on a stable version —
  # which happens by design, since `beta` takes stable releases too.
  try {
    [IO.File]::WriteAllText((Join-Path $data "update-track"), $track)
  } catch {
    Write-Host "warn: could not record the update track in $data; the app may infer it from the version instead."
  }

  # A junction rather than a symlink: it needs no developer mode and no extra
  # privilege, and points at a directory just the same.
  Write-UpdateProgress "build"
  $current = Join-Path $prefix "current"
  if (Test-Path $current) { (Get-Item $current).Delete() }
  Log "pointing $current at $releaseDir"
  New-Item -ItemType Junction -Path $current -Target $releaseDir | Out-Null
  Log "swap complete"

  # ── Update mode ─────────────────────────────────────────────────────────────
  # The task already exists and is RUNNING: the download, verify and unpack above
  # all happened while it kept serving, and the junction has just been repointed.
  # So do not stop it and do not re-register it - ask it to exit, and Task
  # Scheduler restarts it on the new files.
  #
  # Stopping first would blank every display for the length of the download.
  if ($env:STAGE_UPDATE_MODE -eq "swap") {
    # auto-install mode: staged and swapped, but the operator chooses when the
    # displays go dark. Leave the restart-pending marker (same contract as
    # scripts/update.ps1) and stop - the running server keeps serving the OLD
    # build until restarted.
    # A restart the server holds (a service under way) ends the same way.
    $restartHeld = $false
    if (-not $env:STAGE_UPDATE_DEFER_RESTART) {
      $gate = Ask-MayRestart
      $restartHeld = -not $gate[0]
      if ($gate[1]) { Log-Update $gate[1] }
    }
    if ($env:STAGE_UPDATE_DEFER_RESTART -or $restartHeld) {
      Say "Swap complete. Restart deferred."
      if ($env:STAGE_UPDATE_RESTART_PENDING) {
        # The marker is how the app learns a restart is pending; log a failure, carry on.
        try { (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ") | Set-Content $env:STAGE_UPDATE_RESTART_PENDING -ErrorAction Stop } catch {
          Log-Update "could not write the restart-pending marker at $($env:STAGE_UPDATE_RESTART_PENDING); the app offers the restart in Settings only after a few minutes"
        }
      }
      Write-UpdateResult $true ""
      Log "update staged; restart deferred"
      exit 0
    }
    Say "Swap complete. Restarting the running server."
    Write-UpdateProgress "restarting"
    Write-UpdateResult $true ""
    if ($env:STAGE_UPDATE_SERVER_PID) {
      Log "stopping server pid $env:STAGE_UPDATE_SERVER_PID for the restart"
      Start-Sleep -Seconds 1  # let the HTTP response that triggered this flush
      $stop = Stop-Server
      if ($stop[1]) { Log-Update $stop[1] }
      if ($stop[0]) {
        $back = Confirm-ServerBack $taskName
        if ($back[1]) { Log-Update $back[1] }
        if (-not $back[0]) { exit 1 }
      }
    } else {
      Log "WARNING: no STAGE_UPDATE_SERVER_PID given - the new build is in place but nothing was restarted"
    }
    Log "update finished"
    exit 0
  }

  # ── ffmpeg (optional) ───────────────────────────────────────────────────────
  # An update swap returned above and installs nothing.
  Install-Ffmpeg

  # ── Register it ─────────────────────────────────────────────────────────────
  # A scheduled task rather than a Windows service: Node is not a service-aware
  # binary, so a real service would need a third-party wrapper downloaded onto
  # the machine. Task Scheduler is built in and restarts on failure, which is
  # what the in-app updater relies on when it exits to apply a new build.
  Say "Registering the startup task"
  $exe    = Join-Path $current "node.exe"
  $script = Join-Path $current "server.mjs"

  $action = New-ScheduledTaskAction -Execute $exe -Argument "`"$script`"" -WorkingDirectory $current
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
  # RestartCount is an unsignedByte of at least 1 in the Task Scheduler schema, so 255
  # is the most it holds.
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
      -RestartCount 255 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)

  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
      -Principal $principal -Settings $settings | Out-Null

  # The task itself carries no environment, so put the settings where the process
  # will find them: machine-level variables, then start it.
  [Environment]::SetEnvironmentVariable("STAGE_UTILITY_DATA", $data,    "Machine")
  [Environment]::SetEnvironmentVariable("STAGE_UTILITY_PORT", $port,    "Machine")
  [Environment]::SetEnvironmentVariable("STAGE_UTILITY_ROOT", $current, "Machine")
  # Declares how this copy was installed, so the in-app updater picks the right
  # strategy instead of inferring one from the path.
  [Environment]::SetEnvironmentVariable("STAGE_UTILITY_INSTALL_KIND", "tarball", "Machine")
  $env:STAGE_UTILITY_DATA = $data; $env:STAGE_UTILITY_PORT = $port; $env:STAGE_UTILITY_ROOT = $current; $env:STAGE_UTILITY_INSTALL_KIND = "tarball"

  # Registering a task and having it run at boot are different things. Verify
  # the second - an install that skipped it looks identical to one that worked
  # until the building loses power.
  $registered = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue  # GetScheduledTaskBootCheck
  if (-not $registered) { Fail "The startup task was not registered; it would not survive a restart." }
  if (-not ($registered.Triggers | Where-Object { $_.CimClass.CimClassName -eq "MSFT_TaskBootTrigger" })) {
    Fail "The task has no at-startup trigger; it would not come back after a power loss."
  }
  Log "boot: at-startup task registered - will restart after a power loss"

  Start-ScheduledTask -TaskName $taskName

  # ── Confirm it is actually serving ──────────────────────────────────────────
  Say "Waiting for it to come up"
  foreach ($i in 1..30) {
    Start-Sleep -Seconds 1
    try {
      Invoke-WebRequest "http://127.0.0.1:$port/api/state" -UseBasicParsing -TimeoutSec 2 | Out-Null
      $ip = (Get-NetIPAddress -AddressFamily IPv4 |
             Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
             Select-Object -First 1).IPAddress
      if (-not $ip) { $ip = "localhost" }
      Write-Host ""
      Write-Host "Stage Utility $tag is running." -ForegroundColor Green
      Write-Host ""
      Write-Host "  Open   http://${ip}:$port/"
      Write-Host "  Data   $data"
      Write-Host "  Update from Settings -> Advanced -> Updates"
      Write-Host ""
      exit 0
    } catch { }
  }
  Fail "Installed, but it did not answer on port $port within 30s. Check Task Scheduler -> $taskName."
}
finally {
  Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
}
