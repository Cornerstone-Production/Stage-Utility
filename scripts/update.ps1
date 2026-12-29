# update.ps1 — Windows in-app updater. Mirrors scripts/update.sh.
#
#   fast-forward to a release tag -> take the pages the release was built with ->
#   npm ci (without the build tools) -> swap the pages in ; or, when they cannot be
#   taken or swapped in, npm ci with the build tools -> npm run build. Each only when
#   it is needed.
#   on success: write the result file + stop the running server (NSSM /
#               Task Scheduler relaunches it with the new build).
#   on failure: write the result file and leave the running server untouched.
#
# Spawned detached by main/services/updater.ts. Inputs come from env vars:
#   STAGE_UPDATE_REPO / STAGE_UPDATE_BRANCH / STAGE_UPDATE_NODE_DIR /
#   STAGE_UPDATE_SERVER_PID / STAGE_UPDATE_RESULT / STAGE_UPDATE_TAG /
#   STAGE_UPDATE_TAG_COMMIT, and the two that let an older release in, as in
#   update.sh: STAGE_UPDATE_STEP_DOWN (a track switch's target, set by the server's
#   switchTrack only) and STAGE_UPDATE_ALLOW_UNSIGNED (set by hand, never by the server).
$ErrorActionPreference = "Continue"

# Take the token the server made for this update (main/services/update/exit-for-update.ts)
# out of the environment, into a script variable, so nothing this script starts
# inherits it. Called first thing, before anything is started.
function Read-ExitToken {
  $script:ExitToken = $env:STAGE_UPDATE_EXIT_TOKEN
  Remove-Item Env:STAGE_UPDATE_EXIT_TOKEN -ErrorAction SilentlyContinue
}
Read-ExitToken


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

# `Write-Result $true -unchanged`: finished, and nothing was moved, installed or restarted.
function Write-Result($ok, [switch]$unchanged, [switch]$untried) {
  $logText = ""
  try { $logText = Get-Content -Raw $log } catch {}
  if ($logText -and $logText.Length -gt 4000) { $logText = $logText.Substring($logText.Length - 4000) }
  $r = @{ ok = [bool]$ok; finishedAt = (Get-Date).ToUniversalTime().ToString("o"); log = $logText }
  if ($unchanged) { $r.unchanged = $true }
  # A read that failed before anything changed (the fetch): tried again at the next scheduled time.
  if ($untried) { $r.untried = $true }
  # No byte-order mark: Windows PowerShell 5.1's -Encoding utf8 writes one, and the server's JSON.parse rejects it.
  [IO.File]::WriteAllText($result, ($r | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding $false))
  Persist-Run $(if (-not $ok) { "FAILED" } elseif ($unchanged) { "nothing to do" } else { "success" })
}

# Publish the current step so the (still-running) server can broadcast progress.
function Write-Progress-Step($step) {
  try {
    $json = @{ step = $step; at = (Get-Date).ToUniversalTime().ToString("o") } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($progress, $json, (New-Object System.Text.UTF8Encoding $false))
  } catch {}
}

# Run a command of the release's scripts/fetch-web-build.ts, and log the one line it says.
# True only for its own exit 0; anything else is logged as why the pages are built here.
function Use-WebBuild {
  $said = @(node --no-warnings (Join-Path $repo "scripts/fetch-web-build.ts") @args 2>$null)
  $rc = $LASTEXITCODE
  $why = if ($said.Count -gt 0) { "$($said[0])" } else { "" }
  if ($rc -eq 0 -and $why) {
    "[update] $why" | Out-File -Append $log
    return $true
  }
  if ($rc -ne 1 -or -not $why) { $why = "the check of the built pages (scripts/fetch-web-build.ts $($args[0])) exited $rc without deciding" }
  "[update] $why - building the pages here" | Out-File -Append $log
  return $false
}

# Whether a build must install first: when the update needs an install anyway, and also when
# the dependencies did not change but node_modules lacks the build tools. An install that
# takes built pages has none, or old ones, whatever the lockfile did this time: judged by
# what is there (scripts/build-tools.ts).
function Test-BuildInstall([bool]$install, [bool]$build) {
  if ($install -or -not $build) { return $install }
  $said = @(node --no-warnings (Join-Path $repo "scripts/build-tools.ts") 2>$null)
  if ($LASTEXITCODE -eq 0) { return $false }
  $why = if ($said.Count -gt 0) { "$($said[0])" } else { "build-tools.ts ended without deciding" }
  "[update] $why - installing the build tools first" | Out-File -Append $log
  return $true
}

# npm ci, with "--omit=dev" or "--include=dev"; true when it succeeded.
# --include=dev to build: the service runs with NODE_ENV=production, under which npm omits
# devDependencies — but the build tooling (vite, etc.) lives there. Force them in.
function Invoke-NpmCi([string]$dev) {
  Write-Progress-Step "install"
  "[update] npm ci $dev --no-audit --no-fund" | Out-File -Append $log
  npm ci $dev --no-audit --no-fund *>> $log
  return ($LASTEXITCODE -eq 0)
}

try {
  Write-Progress-Step "pull"
  # A tag is verified code (the release workflow tests and builds before tagging);
  # the branch tip may still be in CI or have failed it. The tag is resolved by the
  # server, which orders versions properly. Empty = the server pinned no release: the
  # tip is followed only by a hand run with the override (scripts/update-gate.ts).
  # Set and missing fails.
  $tag = $env:STAGE_UPDATE_TAG
  "[update] git fetch --tags --force origin $branch" | Out-File -Append $log
  git fetch --tags --force origin $branch *>> $log; if ($LASTEXITCODE -ne 0) { $script:untried = $true; throw "git fetch failed" }

  # The one commit this run decides on, resolved once, as in update.sh: every check
  # below is of this commit, and the move goes to it by sha, never by name, which a
  # concurrent `git fetch --tags --force` could move between the check and the move.
  # The branch tip may still be in CI, so a missing tag fails the run rather than
  # quietly installing whatever merged last.
  if ($tag) {
    $target = $tag
    $want = [string](git rev-parse -q --verify "refs/tags/$tag^{commit}" 2>$null)
    if (-not $want) {
      "[update] release tag $tag is not on origin after the fetch - refusing to update to the branch tip instead; nothing was changed" | Out-File -Append $log
      throw "release tag $tag missing"
    }
  } else {
    $target = "origin/$branch"
    $want = [string](git rev-parse -q --verify "refs/remotes/origin/$branch^{commit}" 2>$null)
    if (-not $want) {
      "[update] $target does not name a commit after the fetch - refusing; nothing was changed" | Out-File -Append $log
      throw "$target missing"
    }
  }
  # `fetch --tags --force` takes whatever origin says the tag is, so the commit
  # GitHub names for it (passed by the server when it could read it) has the
  # final say. A mismatch is a tag moved or served from somewhere else.
  $tagCommit = $env:STAGE_UPDATE_TAG_COMMIT
  if ($tag -and $tagCommit -and $want -ne $tagCommit) {
    "[update] release tag $tag is at $($want.Substring(0, 12)) after the fetch, but GitHub names $($tagCommit.Substring(0, [Math]::Min(12, $tagCommit.Length))) for it - refusing; nothing was changed" | Out-File -Append $log
    throw "release tag $tag moved"
  }
  # A checkout already past the newest release has nothing to install, and that is not
  # a failure. Told from a rollback by the installed version, as in update.sh.
  if ($tag -and -not $env:STAGE_UPDATE_CHECKOUT -and [string](git rev-parse HEAD 2>$null) -ne $want) {
    git merge-base --is-ancestor $want HEAD 2>$null
    if ($LASTEXITCODE -eq 0) {
      $running = ""
      try { $running = [string]((git show HEAD:package.json 2>$null | Out-String | ConvertFrom-Json).version) } catch {}
      if ($running -and "v$($running.TrimStart('v'))" -eq $tag) {
        "[update] this install is newer than $tag, the latest release; it will update at the next one - nothing was changed" | Out-File -Append $log
        Write-Result $true -unchanged
        exit 0
      }
    }
  }
  # May this box move to $tag at all (scripts/update-gate.ts: no older version, no
  # unsigned release, no unverified tip without the override), and is it ours?
  # Any doubt refuses, as in update.sh. The branch goes first: an empty tag is dropped
  # from a native command's arguments by Windows PowerShell.
  $gate = @(node --no-warnings (Join-Path $repo "scripts/update-gate.ts") $branch $tag 2>&1)
  $gateRc = $LASTEXITCODE
  if ($gate.Count -gt 0) { ($gate | ForEach-Object { "$_" }) | Out-File -Append $log }
  # Only a decision goes ahead, as in update.sh: 0 (verify the release) or 3 (unverified,
  # saying why on a line that starts with "[update] "). Anything else, either silent, or
  # any other status, refuses.
  $said = [bool]($gate | Where-Object { "$_".StartsWith("[update] ") })
  if ($gateRc -ne 0 -and -not (($gateRc -eq 1 -or $gateRc -eq 3) -and $said)) {
    "[update] the release check (scripts/update-gate.ts) exited $gateRc without deciding - refusing; nothing was changed" | Out-File -Append $log
    throw "release $tag refused"
  }
  if ($gateRc -eq 1) { throw "release $tag refused" }
  # Fail closed, as in update.sh: unverified only for a hand run with the override, a
  # pinned release and a branch tip alike.
  if ($gateRc -eq 3 -and $env:STAGE_UPDATE_ALLOW_UNSIGNED -ne "1") {
    "[update] the release check (scripts/update-gate.ts) let $target through unverified without STAGE_UPDATE_ALLOW_UNSIGNED=1 - refusing; nothing was changed" | Out-File -Append $log
    throw "release $target refused"
  }
  if ($gateRc -eq 0) {
    # Is it ours? As in update.sh: scripts/verify-release.ts, run from this working
    # tree, which the fetch has not touched, checks $tag at $want, the commit this run
    # moves to. Only its own exit 0 goes ahead.
    $said = @(node --no-warnings (Join-Path $repo "scripts/verify-release.ts") $tag $want 2>$null)
    $verifyRc = $LASTEXITCODE
    $why = if ($said.Count -gt 0) { "$($said[0])" } else { "" }
    if ($verifyRc -eq 0 -and $why) {
      "[update] $why" | Out-File -Append $log
    } else {
      if ($verifyRc -ne 1 -or -not $why) { $why = "the signature check (scripts/verify-release.ts) exited $verifyRc without deciding" }
      "[update] $why - refusing $tag; nothing was changed" | Out-File -Append $log
      throw "release $tag refused"
    }
  }

  if ($env:STAGE_UPDATE_CHECKOUT) {
    # Switching tracks: point the local branch at the target, wherever it was.
    "[update] git checkout -B $branch $want ($target)" | Out-File -Append $log
    git checkout -B $branch $want *>> $log; if ($LASTEXITCODE -ne 0) { throw "git checkout failed" }
  } else {
    # --ff-only so a box that has somehow diverged fails loudly instead of having
    # its history rewritten underneath it.
    "[update] git merge --ff-only $want ($target)" | Out-File -Append $log
    git merge --ff-only $want *>> $log; if ($LASTEXITCODE -ne 0) { throw "git merge failed" }
  }
  # A fast-forward to an ancestor (an older tag, or a tip the checkout is already
  # past) succeeds and moves nothing, so every move is judged by where HEAD is,
  # never by the command's status.
  $at = [string](git rev-parse HEAD 2>$null)
  if ($at -ne $want) {
    "[update] the checkout is not at $target ($($want.Substring(0, 12))) after the move (a fast-forward cannot go back; STAGE_UPDATE_CHECKOUT=1 moves it) - refusing" | Out-File -Append $log
    throw "$target not reached"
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
  # Whether a package the server runs changed, or only the build tools did.
  $runtimeChanged = $true
  # What is installed and built is judged from the commit the last clean install and build
  # finished on (build/.built-rev, removed before any install or build and written again
  # only once the install has succeeded and the pages are in place), not from HEAD before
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
    $manifest = '{"deps":true,"manifest":true,"runtime":true}'
    # A failing native command does not throw, so its exit code decides: anything but 0 keeps the safe default.
    try {
      $out = (node --no-warnings (Join-Path $repo "scripts/manifest-changed.ts") $base $newRev)
      if ($LASTEXITCODE -eq 0) { $manifest = $out } else { "[update] manifest-changed.ts exited $LASTEXITCODE - reinstalling and rebuilding" | Out-File -Append $log }
    } catch {}
    if ($manifest -match '"deps":true') { $needInstall = $true; $needBuild = $true }
    if ($manifest -match '"manifest":true') { $needBuild = $true }
    if ($manifest -match '"runtime":false') { $runtimeChanged = $false }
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

  # The pages this release was built with, in place of building them here, as in
  # update.sh: only for a release, checked with the key of the tree installed before the
  # move ($oldRev), and taken only on the script's own exit 0. Anything else builds here
  # and never fails the update. Taken now and swapped in last, after the install, so an
  # install that fails leaves the old pages under the old server.
  $pagesReady = $false
  $buildInstall = $needInstall
  if ($needBuild -and $tag) {
    if (-not (Test-Path "scripts/fetch-web-build.ts")) {
      "[update] $tag is from before releases carried their built pages - building them here" | Out-File -Append $log
    } else {
      Write-Progress-Step "pages"
      $pagesReady = Use-WebBuild "take" $tag $newRev $oldRev
    }
  }
  $unchanged = "dependencies unchanged"
  if ($pagesReady) {
    if ($needInstall -and -not $runtimeChanged) {
      $unchanged = "only build tools changed, and the pages came built"
      $needInstall = $false
    }
  } else {
    $needInstall = Test-BuildInstall $needInstall $needBuild
  }

  if ($needInstall) {
    # The server runs without the build tools, so none are installed beside built pages.
    if (-not (Invoke-NpmCi $(if ($pagesReady) { "--omit=dev" } else { "--include=dev" }))) {
      # Nothing was swapped, so the pages in use are still the old ones and nothing here is needed.
      if ($pagesReady) { Remove-Item -Recurse -Force "build/.web-build" -ErrorAction SilentlyContinue }
      throw "npm ci failed"
    }
  } else {
    "[update] $unchanged — skipping npm ci" | Out-File -Append $log
  }

  # On what this run took, never on finding the folder there.
  if ($pagesReady) {
    if (Use-WebBuild "place" $tag $newRev) {
      $needBuild = $false
    } elseif (Test-BuildInstall $buildInstall $needBuild) {
      # As if nothing had been taken: this run may have left the build tools out, or removed them.
      if (-not (Invoke-NpmCi "--include=dev")) { throw "npm ci failed" }
    }
  }

  if ($needBuild) {
    Write-Progress-Step "build"
    "[update] npm run build" | Out-File -Append $log
    npm run build *>> $log; if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
    # What a run that could not swap the pages in, or was stopped, left. Only now: its old/
    # may hold the only copy of the pages the build has just replaced.
    Remove-Item -Recurse -Force "build/.web-build" -ErrorAction SilentlyContinue
  } elseif (-not $pagesReady) {
    "[update] no renderer changes — skipping npm run build (backend runs via tsx)" | Out-File -Append $log
  }
  # Installed, and its pages in place, on this commit: the next update judges what it needs from here.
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
  Write-Result $false -untried:$script:untried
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
      $why = "could not write the restart-pending marker at $($env:STAGE_UPDATE_RESTART_PENDING); the app offers the restart in Settings only after a few minutes"
      "[update] $why" | Out-File -Append $log
      if ($ulog) { try { "$((Get-Date).ToUniversalTime().ToString("o")) [update.ps1] $why" | Out-File -Append -Encoding utf8 $ulog } catch {} }
    }
  }
  if (-not $restartHeld) { "[update] build applied; restart deferred (auto-install mode)" | Out-File -Append $log }
  exit 0
}

Write-Progress-Step "restarting"
Write-Result $true

# Let the HTTP response flush, then restart by stopping the server (Stop-Server). Its
# lines go to update.log as well as /log: the server they would reach /log through is
# stopping, or already gone.
function Write-StopNote($m) {
  "[update] $m" | Out-File -Append $log
  if ($ulog) { try { "$((Get-Date).ToUniversalTime().ToString("o")) [update.ps1] $m" | Out-File -Append -Encoding utf8 $ulog } catch {} }
}
Start-Sleep -Seconds 2
if ($env:STAGE_UPDATE_SERVER_PID) {
  $stop = Stop-Server
  if ($stop[1]) { Write-StopNote $stop[1] }
  if ($stop[0]) {
    # The task installers register (install.ps1).
    $back = Confirm-ServerBack "StageUtility"
    if ($back[1]) { Write-StopNote $back[1] }
    if (-not $back[0]) { exit 1 }
  }
}
