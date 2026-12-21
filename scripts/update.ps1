# update.ps1 — Windows in-app updater. Mirrors scripts/update.sh.
#
#   fast-forward to a release tag -> npm ci -> npm run build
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

# Where a release's assets download from. main/services/github-repo.ts spells the
# same place for the server; this script cannot import it.
$releaseDownload = "https://github.com/Cornerstone-Production/Stage-Utility/releases/download"
# The manifest is one line and its signature a few hundred bytes.
$assetCap = 4096

# One asset of release $tag into $dest: $null, or why not. GitHub answers a release
# download with a redirect to its asset host, which is followed by hand, only to that
# host and only once. curl.exe, which Windows 10 and later ship (`curl` alone is
# Invoke-WebRequest in Windows PowerShell), with the flags fetch_asset in update.sh uses.
function Get-ReleaseAsset($tag, $name, $dest) {
  $curl = Get-Command curl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $curl) { return "curl.exe is not on this machine, so $name for $tag cannot be downloaded" }
  $flags = @("-sS", "--proto", "=https", "--max-redirs", "0", "--connect-timeout", "10", "--max-time", "30", "--max-filesize", "$assetCap", "-o", $dest)
  $out = [string](& $curl.Source @flags -w '%{http_code} %{redirect_url}' "$releaseDownload/$tag/$name" 2>$null)
  if ($LASTEXITCODE -ne 0) { return "could not download $name for $tag (curl exit $LASTEXITCODE)" }
  $at = $out.IndexOf(' ')
  $code = if ($at -ge 0) { $out.Substring(0, $at) } else { $out }
  $loc = if ($at -ge 0) { $out.Substring($at + 1) } else { "" }
  if (@("301", "302", "303", "307", "308") -contains $code) {
    if (-not ($loc.StartsWith("https://objects.githubusercontent.com/", [StringComparison]::Ordinal) -or $loc.StartsWith("https://release-assets.githubusercontent.com/", [StringComparison]::Ordinal))) {
      $shown = (($loc -split '\?')[0] -replace '[^A-Za-z0-9:/._-]', '')
      if ($shown.Length -gt 120) { $shown = $shown.Substring(0, 120) }
      return "GitHub sent the download of $name for $tag to $shown, which is not its release asset host"
    }
    $code = [string](& $curl.Source @flags -w '%{http_code}' $loc 2>$null)
    if ($LASTEXITCODE -ne 0) { return "could not download $name for $tag from GitHub's asset host (curl exit $LASTEXITCODE)" }
    if ($code -ne "200") { return "could not download $name for $tag (HTTP $($code.Substring(0, [Math]::Min(3, $code.Length))) from GitHub's asset host)" }
  } elseif ($code -ne "200") {
    return "could not download $name for $tag (HTTP $($code.Substring(0, [Math]::Min(3, $code.Length))))"
  }
  if ((Get-Item -LiteralPath $dest).Length -gt $assetCap) { return "$name for $tag is larger than $assetCap bytes" }
  return $null
}

# openssl on the PATH, else the one Git for Windows ships beside git.
function Find-OpenSsl {
  $c = Get-Command openssl -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c) { return $c.Source }
  $exec = (git --exec-path 2>$null)
  if ($exec) {
    foreach ($rel in @("../../bin/openssl.exe", "../../../usr/bin/openssl.exe")) {
      $p = Join-Path $exec $rel
      if (Test-Path -LiteralPath $p) { return (Resolve-Path -LiteralPath $p).Path }
    }
  }
  return $null
}

# Is release $tag ours? As verify_release and scripts/release-manifest.sh in update.sh:
# its signed manifest (release-commit.txt) must verify against the release signing key
# of the tree installed now, never the fetched one, and be exactly the line naming $tag
# at the commit the fetched tag is at. $null, or why not; nothing is left behind.
function Test-Release($tag) {
  $dir = Join-Path ([IO.Path]::GetTempPath()) ("stage-update-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force $dir | Out-Null
  try {
    $have = [string](git rev-parse -q --verify "refs/tags/$tag^{commit}" 2>$null)
    $pem = (git show "HEAD:scripts/kiosk/release-signing.pub.pem" 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $pem) { return "the installed tree has no release signing key (scripts/kiosk/release-signing.pub.pem) to check $tag against" }
    # ASCII by hand: Windows PowerShell's > writes UTF-16, which openssl cannot read.
    $key = Join-Path $dir "key.pem"
    [IO.File]::WriteAllText($key, ((@($pem) -join "`n") + "`n"), [Text.Encoding]::ASCII)
    $manifest = Join-Path $dir "release-commit.txt"
    $sig = Join-Path $dir "release-commit.txt.sig"
    $why = Get-ReleaseAsset $tag "release-commit.txt" $manifest
    if (-not $why) { $why = Get-ReleaseAsset $tag "release-commit.txt.sig" $sig }
    if ($why) { return $why }
    $openssl = Find-OpenSsl
    if (-not $openssl) { return "openssl is not installed (Git for Windows ships one), so the release's signature cannot be checked" }
    # The signature first: nothing in the manifest is read until it is ours.
    & $openssl dgst -sha256 -verify $key -signature $sig $manifest *> $null
    if ($LASTEXITCODE -ne 0) { return "release-commit.txt.sig does not verify against the installed release signing key" }
    $got = [IO.File]::ReadAllText($manifest)
    if ($have -cnotmatch '^[0-9a-f]{40}$' -or $got -cne "$tag $have`n") {
      $said = (($got -split "`n")[0] -replace '[^0-9A-Za-z. -]', '?')
      if ($said.Length -gt 120) { $said = $said.Substring(0, 120) }
      return "the signed manifest names '$said', not $tag at $have"
    }
    "[update] release-commit.txt is signed by the installed release signing key and names $tag at $($have.Substring(0, 12))" | Out-File -Append $log
    return $null
  } finally {
    Remove-Item -Recurse -Force -LiteralPath $dir -ErrorAction SilentlyContinue
  }
}

function Write-Result($ok) {
  $logText = ""
  try { $logText = Get-Content -Raw $log } catch {}
  if ($logText -and $logText.Length -gt 4000) { $logText = $logText.Substring($logText.Length - 4000) }
  @{ ok = [bool]$ok; finishedAt = (Get-Date).ToUniversalTime().ToString("o"); log = $logText } |
    ConvertTo-Json -Compress | Set-Content -Encoding utf8 $result
  Persist-Run $(if ($ok) { "success" } else { "FAILED" })
}

# Publish the current step so the (still-running) server can broadcast progress.
function Write-Progress-Step($step) {
  try {
    @{ step = $step; at = (Get-Date).ToUniversalTime().ToString("o") } |
      ConvertTo-Json -Compress | Set-Content -Encoding utf8 $progress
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
  # May this box move to $tag at all (scripts/update-gate.ts: no older version, no
  # unsigned release, no unverified tip on a track that releases), and is it ours?
  # Any doubt refuses, as in update.sh. The branch goes first: an empty tag is dropped
  # from a native command's arguments by Windows PowerShell.
  $gate = @(node --no-warnings (Join-Path $repo "scripts/update-gate.ts") $branch $tag 2>&1)
  $gateRc = $LASTEXITCODE
  if ($gate.Count -gt 0) { ($gate | ForEach-Object { "$_" }) | Out-File -Append $log }
  if ($gateRc -eq 0) {
    $why = Test-Release $tag
    if ($why) {
      "[update] $why - refusing $tag; nothing was changed" | Out-File -Append $log
      throw "release $tag refused"
    }
  } elseif ($gateRc -ne 3) {
    # Its own refusal says why. Anything else (a node too old to run it, a crash)
    # still refuses, and says so on a line /log shows.
    if ($gateRc -ne 1 -or -not ($gate | Where-Object { "$_".StartsWith("[update] ") })) {
      "[update] the release check (scripts/update-gate.ts) exited $gateRc without deciding - refusing; nothing was changed" | Out-File -Append $log
    }
    throw "release $tag refused"
  }
  $target = if ($tag) { $tag } else { "origin/$branch" }
  # The commit this run decided on (the verified release, or the tip it may follow),
  # resolved before the move: after any move, HEAD must be exactly there.
  $wantRef = if ($tag) { "refs/tags/$tag^{commit}" } else { "refs/remotes/origin/$branch^{commit}" }
  $want = [string](git rev-parse -q --verify $wantRef 2>$null)
  if (-not $want) {
    "[update] $target does not name a commit after the fetch - refusing; nothing was changed" | Out-File -Append $log
    throw "$target missing"
  }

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
    (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ") |
      Out-File -FilePath $env:STAGE_UPDATE_RESTART_PENDING -Encoding ascii -Force
  }
  if (-not $restartHeld) { "[update] build applied; restart deferred (auto-install mode)" | Out-File -Append $log }
  exit 0
}

Write-Progress-Step "restarting"
Write-Result $true

# Let the HTTP response flush, then restart by stopping the server.
Start-Sleep -Seconds 2
if ($env:STAGE_UPDATE_SERVER_PID) {
  Stop-Process -Id ([int]$env:STAGE_UPDATE_SERVER_PID) -Force -ErrorAction SilentlyContinue
}
