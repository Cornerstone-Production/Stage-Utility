# update.ps1 — Windows in-app updater. Mirrors scripts/update.sh.
#
#   fast-forward to a release tag -> npm ci -> npm run build
#   on success: write the result file + stop the running server (NSSM /
#               Task Scheduler relaunches it with the new build).
#   on failure: write the result file and leave the running server untouched.
#
# Spawned detached by main/services/updater.ts. Inputs come from env vars:
#   STAGE_UPDATE_REPO / STAGE_UPDATE_BRANCH / STAGE_UPDATE_NODE_DIR /
#   STAGE_UPDATE_SERVER_PID / STAGE_UPDATE_RESULT
$ErrorActionPreference = "Continue"

$repo   = if ($env:STAGE_UPDATE_REPO)   { $env:STAGE_UPDATE_REPO }   else { Split-Path -Parent $PSScriptRoot }
if ($env:STAGE_UPDATE_NODE_DIR) { $env:PATH = "$($env:STAGE_UPDATE_NODE_DIR);$($env:PATH)" }
$branch = if ($env:STAGE_UPDATE_BRANCH) { $env:STAGE_UPDATE_BRANCH } else { (git -C $repo rev-parse --abbrev-ref HEAD).Trim() }
$result = if ($env:STAGE_UPDATE_RESULT) { $env:STAGE_UPDATE_RESULT } else { Join-Path $repo "update-result.json" }
$progress = if ($env:STAGE_UPDATE_PROGRESS) { $env:STAGE_UPDATE_PROGRESS } else { Join-Path $repo "update-progress.json" }
# Persistent, size-capped update log (server trims it; we append a bounded tail).
$ulog = $env:STAGE_UPDATE_LOG

Set-Location $repo
$log = New-TemporaryFile
# Commit before the pull. What to reinstall and rebuild is judged from
# build/.built-rev instead (below).
$oldRev = (git rev-parse HEAD 2>$null)
if (-not $oldRev) { $oldRev = "none" }

# Append this run's outcome + a bounded tail of its output to the persistent
# update log, so the git/npm detail survives the restart and shows in /log.
function Persist-Run($outcome) {
  if (-not $ulog) { return }
  try {
    $kind = if ($env:STAGE_UPDATE_CHECKOUT) { "track-switch" } else { "update" }
    $stamp = (Get-Date).ToUniversalTime().ToString("o")
    $tail = ""
    try { $tail = Get-Content -Raw $log } catch {}
    if ($tail -and $tail.Length -gt 8000) { $tail = $tail.Substring($tail.Length - 8000) }
    "$stamp [update.ps1] ==== $kind on $branch finished: $outcome ====`n$tail" | Out-File -Append -Encoding utf8 $ulog
  } catch {}
}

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

# Stop the server for its restart, only while its pid still names the process this
# update started beside ($script:ServerId, read by Get-ServerIdentity when the script
# started). One that could not be read then is not stopped either. Whatever is not
# stopped leaves the restart pending, as a held one does, so a server still running
# offers it in Settings rather than waiting on a restart that is not coming. The
# start time is compared to the second: off Windows, .NET works it out from the time
# since boot, so two reads of one process can differ by a fraction. The same two
# functions are in scripts/update.ps1 and install.ps1, and their bash twins in
# update.sh and install.sh; scripts/update-scripts.test.ts holds each pair to the
# same text and runs all four. Returns @(stopped?, why not), saying so when the
# marker could not be written.
function Stop-Server {
  $serverPid = $env:STAGE_UPDATE_SERVER_PID
  $was = $script:ServerId
  $now = Get-ServerIdentity
  if (-not $was) {
    $why = "restart held: the server's process (pid $serverPid) could not be identified when this update started, so it is not signalled"
  } elseif (-not $now -or $now.Name -ne $was.Name -or [Math]::Abs(($now.Started - $was.Started).TotalSeconds) -ge 1) {
    $why = "not signalling pid $serverPid, which is no longer the server this update started beside: that process has exited, and the number may now be another process's"
  } else {
    Stop-Process -Id ([int]$serverPid) -Force -ErrorAction SilentlyContinue
    return @($true, "")
  }
  $pending = "the new build is installed and waits for a restart from Settings"
  if ($env:STAGE_UPDATE_RESTART_PENDING) {
    try { (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ") | Set-Content -Path $env:STAGE_UPDATE_RESTART_PENDING -Encoding ascii -ErrorAction Stop } catch {
      $pending = "the new build is installed, but the restart-pending marker at $($env:STAGE_UPDATE_RESTART_PENDING) could not be written, so the app will not show that a restart is waiting"
    }
  }
  return @($false, "$why; $pending")
}
$script:ServerId = Get-ServerIdentity

function Write-Result($ok) {
  $logText = ""
  try { $logText = Get-Content -Raw $log } catch {}
  if ($logText -and $logText.Length -gt 4000) { $logText = $logText.Substring($logText.Length - 4000) }
  # No byte-order mark: Windows PowerShell 5.1's -Encoding utf8 writes one, and the server's JSON.parse rejects it.
  $json = @{ ok = [bool]$ok; finishedAt = (Get-Date).ToUniversalTime().ToString("o"); log = $logText } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($result, $json, (New-Object System.Text.UTF8Encoding $false))
  Persist-Run $(if ($ok) { "success" } else { "FAILED" })
}

# Publish the current step so the (still-running) server can broadcast progress.
function Write-Progress-Step($step) {
  try {
    $json = @{ step = $step; at = (Get-Date).ToUniversalTime().ToString("o") } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($progress, $json, (New-Object System.Text.UTF8Encoding $false))
  } catch {}
}

try {
  Write-Progress-Step "pull"
  # A tag is verified code (the release workflow tests and builds before tagging);
  # the branch tip may still be in CI or have failed it. The tag is resolved by the
  # server, which orders versions properly. Empty = the track has never released,
  # so follow the tip rather than refusing to update at all. Set and missing fails.
  $tag = $env:STAGE_UPDATE_TAG
  "[update] git fetch --tags --force origin $branch" | Out-File -Append $log
  git fetch --tags --force origin $branch *>> $log; if ($LASTEXITCODE -ne 0) { throw "git fetch failed" }

  # The server pinned this release; landing anywhere else is not this update. The
  # branch tip may still be in CI, so a missing tag fails the run rather than
  # quietly installing whatever merged last.
  if ($tag) {
    git rev-parse -q --verify "refs/tags/$tag^{commit}" *>> $log
    if ($LASTEXITCODE -ne 0) {
      "[update] release tag $tag is not on origin after the fetch - refusing to update to the branch tip instead; nothing was changed" | Out-File -Append $log
      throw "release tag $tag missing"
    }
    # `fetch --tags --force` takes whatever origin says the tag is, so the commit
    # GitHub names for it (passed by the server when it could read it) has the
    # final say. A mismatch is a tag moved or served from somewhere else.
    $tagCommit = $env:STAGE_UPDATE_TAG_COMMIT
    if ($tagCommit) {
      $have = (git rev-parse -q --verify "refs/tags/$tag^{commit}" 2>$null)
      if ($have -ne $tagCommit) {
        $haveShort = if ($have) { $have.Substring(0, 12) } else { "" }
        "[update] release tag $tag is at $haveShort after the fetch, but GitHub names $($tagCommit.Substring(0, [Math]::Min(12, $tagCommit.Length))) for it - refusing; nothing was changed" | Out-File -Append $log
        throw "release tag $tag moved"
      }
    }
  }
  $target = if ($tag) { $tag } else { "origin/$branch" }

  if ($env:STAGE_UPDATE_CHECKOUT) {
    # Switching tracks: point the local branch at the target, wherever it was.
    "[update] git checkout -B $branch $target" | Out-File -Append $log
    git checkout -B $branch $target *>> $log; if ($LASTEXITCODE -ne 0) { throw "git checkout failed" }
  } else {
    # --ff-only so a box that has somehow diverged fails loudly instead of having
    # its history rewritten underneath it.
    "[update] git merge --ff-only $target" | Out-File -Append $log
    git merge --ff-only $target *>> $log; if ($LASTEXITCODE -ne 0) { throw "git merge failed" }
  }
  if ($tag) { "[update] now on release $tag" | Out-File -Append $log }
  # Decide what's actually needed. The backend runs via tsx (no build), so a
  # backend-only update just needs a restart. Reinstall only when the lockfile
  # changed; rebuild only when renderer/build inputs changed. Default to doing the
  # work whenever we can't tell (no record of a finished build, or build/ missing, or
  # no build/servicecue: a build whose page bundle failed leaves none, and the next
  # update tries again).
  $newRev = (git rev-parse HEAD 2>$null); if (-not $newRev) { $newRev = "none" }
  $needInstall = $true
  $needBuild = $true
  # What is installed and built is judged from the commit the last clean install and build
  # finished on (build/.built-rev, removed before any install or build and written again
  # only once both have succeeded), not from HEAD before
  # the pull: a failed `npm ci` or build leaves HEAD on the new commit, and a retry that diffed
  # from there would see nothing to do and restart onto a tree that never built.
  $base = "none"
  if (Test-Path "build/.built-rev") {
    $base = [string](Get-Content "build/.built-rev" -TotalCount 1)
    git cat-file -e "$base^{commit}" 2>$null
    if ($LASTEXITCODE -ne 0) {
      "[update] build/.built-rev names a commit this checkout does not have - reinstalling and rebuilding" | Out-File -Append $log
      $base = "none"
    }
  } else {
    "[update] no record of a finished install and build (build/.built-rev) - reinstalling and rebuilding" | Out-File -Append $log
  }
  # A missing page bundle is a reason to build, unless the build that left it missing says it
  # failed on the commit this update starts from (build/servicecue.failed: the commit, then why):
  # a bundle that keeps failing must not cost every update a reinstall and a build.
  $bundleKnownFailed = $false
  if (-not (Test-Path "build/servicecue/deploy.json") -and (Test-Path "build/servicecue.failed")) {
    if ((Get-Content "build/servicecue.failed" -TotalCount 1) -eq $base) { $bundleKnownFailed = $true }
  }
  if ($base -ne "none" -and $newRev -ne "none" -and (Test-Path "build") -and ((Test-Path "build/servicecue/deploy.json") -or $bundleKnownFailed)) {
    $changed = (git diff --name-only $base $newRev 2>$null)
    # A diff that fails is not "nothing changed": the work stays on.
    if ($LASTEXITCODE -eq 0) {
      "[update] changed files since the last build:" | Out-File -Append $log
      ($changed | ForEach-Object { "[update]   $_" }) | Out-File -Append $log
      $needInstall = $false
      $needBuild = $false
    } else {
      "[update] git diff $base $newRev failed - reinstalling and rebuilding" | Out-File -Append $log
    }
  }
  if (-not $needInstall) {
    # The manifests are judged by CONTENT, not filename. Every release carries a
    # version bump that rewrites package.json and package-lock.json without
    # changing a single dependency — matching on the path made this skip fire on
    # every update, so it never once saved the work it exists to save.
    $manifest = '{"deps":true,"manifest":true}'
    # A failing native command does not throw, so its exit code decides: anything but 0 keeps the safe default.
    try {
      $out = (node --no-warnings (Join-Path $repo "scripts/manifest-changed.ts") $base $newRev)
      if ($LASTEXITCODE -eq 0) { $manifest = $out } else { "[update] manifest-changed.ts exited $LASTEXITCODE - reinstalling and rebuilding" | Out-File -Append $log }
    } catch {}
    if ($manifest -match '"deps":true') { $needInstall = $true; $needBuild = $true }
    if ($manifest -match '"manifest":true') { $needBuild = $true }
    # scripts/build-inputs.ts lists the build inputs; unreadable means rebuild.
    $inputs = "true"
    try {
      $out = (($changed | Out-String) | node --no-warnings (Join-Path $repo "scripts/build-inputs.ts"))
      if ($LASTEXITCODE -eq 0) { $inputs = $out } else { "[update] build-inputs.ts exited $LASTEXITCODE - rebuilding" | Out-File -Append $log }
    } catch {}
    if ($inputs -ne "false") { $needBuild = $true }
  }

  # Nothing changed that the build reads: the failed bundle is still the failed bundle, now on this commit.
  if ($bundleKnownFailed -and -not $needBuild) {
    $why = @(Get-Content "build/servicecue.failed" | Select-Object -Skip 1)
    (@($newRev) + $why) | Set-Content "build/servicecue.failed"
    "[update] the page bundle failed to build on the last build and no build input changed - not retrying (build/servicecue.failed)" | Out-File -Append $log
  }

  # The record names a tree this run is about to change: gone until the work succeeds, so a
  # failed install or build leaves none and the next run does the whole of it again, whatever
  # the commit it lands on. A record left behind would name the last good commit over a
  # node_modules that `npm ci` has already emptied.
  if ($needInstall -or $needBuild) {
    try {
      if (Test-Path "build/.built-rev") { Remove-Item -Force "build/.built-rev" -ErrorAction Stop }
    } catch {
      "[update] could not remove build/.built-rev before the install and build" | Out-File -Append $log
      throw
    }
  }

  if ($needInstall) {
    Write-Progress-Step "install"
    # --include=dev: the service runs with NODE_ENV=production, under which npm omits
    # devDependencies — but the build tooling (vite, etc.) lives there. Force them in.
    "[update] npm ci --include=dev" | Out-File -Append $log
    npm ci --include=dev *>> $log;        if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }
  } else {
    "[update] dependencies unchanged — skipping npm ci" | Out-File -Append $log
  }

  if ($needBuild) {
    Write-Progress-Step "build"
    "[update] npm run build" | Out-File -Append $log
    npm run build *>> $log; if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
  } else {
    "[update] no renderer changes — skipping npm run build (backend runs via tsx)" | Out-File -Append $log
  }
  # Installed and built on this commit: the next update judges what it needs from here.
  # A record that cannot be written costs the next update a full install and build.
  try {
    New-Item -ItemType Directory -Force "build" | Out-Null
    Set-Content -Encoding ascii -Path "build/.built-rev.tmp" -Value $newRev -ErrorAction Stop
    Move-Item -Force "build/.built-rev.tmp" "build/.built-rev" -ErrorAction Stop
  } catch {
    "[update] could not record $newRev as installed and built (build/.built-rev); the next update reinstalls and rebuilds" | Out-File -Append $log
  }
} catch {
  $_ | Out-File -Append $log
  Write-Result $false
  exit 1
}

# auto-install mode: the build is applied but the operator chooses when the
# displays go dark. Leave the marker the app reports as "restart pending" and stop
# here — the running process keeps serving the OLD build until someone restarts.
# A restart the server holds (a service under way) ends the same way.
$restartHeld = $false
if (-not $env:STAGE_UPDATE_DEFER_RESTART) {
  $gate = Ask-MayRestart
  $restartHeld = -not $gate[0]
  if ($gate[1]) { "[update] $($gate[1])" | Out-File -Append $log }
}
if ($env:STAGE_UPDATE_DEFER_RESTART -or $restartHeld) {
  Write-Result $true
  if ($env:STAGE_UPDATE_RESTART_PENDING) {
    # The marker is how the app learns a restart is pending; without it the update
    # is applied but nothing says so. The result is already written, so the failure
    # goes to update.log. Log it, and carry on: the build is done.
    try {
      (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ") |
        Out-File -FilePath $env:STAGE_UPDATE_RESTART_PENDING -Encoding ascii -Force -ErrorAction Stop
    } catch {
      $why = "could not write the restart-pending marker at $($env:STAGE_UPDATE_RESTART_PENDING); the app will not show that a restart is waiting"
      "[update] $why" | Out-File -Append $log
      if ($ulog) { try { "$((Get-Date).ToUniversalTime().ToString("o")) [update.ps1] $why" | Out-File -Append -Encoding utf8 $ulog } catch {} }
    }
  }
  if (-not $restartHeld) { "[update] build applied; restart deferred (auto-install mode)" | Out-File -Append $log }
  exit 0
}

Write-Progress-Step "restarting"
Write-Result $true

# Let the HTTP response flush, then restart by stopping the server. A server that is
# not stopped may already be gone, so why goes to update.log.
Start-Sleep -Seconds 2
if ($env:STAGE_UPDATE_SERVER_PID) {
  $stop = Stop-Server
  if (-not $stop[0] -and $ulog) {
    try { "$((Get-Date).ToUniversalTime().ToString("o")) [update.ps1] $($stop[1])" | Out-File -Append -Encoding utf8 $ulog } catch {}
  }
}
