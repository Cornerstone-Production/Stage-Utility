# Keeps this PC's kiosk launcher on the server's version.
#
# install-windows.ps1 puts this in %ProgramFiles%\StageUtility\kiosk-update.ps1 and
# registers it as the scheduled task StageUtilityKioskUpdate, which runs it as
# SYSTEM every five minutes. It lives in Program Files, which only an
# administrator can write to, because it runs as SYSTEM.
#
# The state folder in ProgramData is locked by the installer (SYSTEM and
# Administrators, read for the kiosk's account), but one an older installer left
# lets any user create files. So before it replaces kiosk.ps1 this checks that
# nobody but SYSTEM and Administrators owns or can write the folder or the file,
# and refuses (state failed, "run the installer again") when somebody can. The new
# kiosk.ps1 is then given the folder's ACL, not the one it was staged under.
#
# Each run asks the server GET /api/machine-updates/check whether the launcher
# (kiosk.ps1 in the state folder) should be replaced. The server decides (the
# operator's switch, and a version that already failed here); this does what the
# answer says. Replacing a file restarts nothing, so service times do not hold it. To replace it, it
# downloads kiosk-windows.ps1, checks its SHA-256 against the one the server
# named, checks the release's signature of it (kiosk-windows.ps1.sig) against the
# release signing key the installer left beside this script, checks that it
# parses, and only then moves it over kiosk.ps1. Nothing is restarted: the new
# launcher runs at the next sign-in or when the browser exits. Any failure leaves
# kiosk.ps1 as it was and is reported on the next check.
#
# The key is release-signing.pub.xml in Program Files, written by the installer
# from the server it was run from, and never fetched here: a server, or whatever
# answers in its place, can say when to update but cannot sign a launcher of its
# own. RSA-3072, PKCS#1 v1.5, SHA-256, which .NET Framework's RSA verifies with no
# module installed (see main/services/release-signing-key.ts).
#
# Two kinds of failure. One that would happen again (a digest that does not match,
# a signature that does not verify, no readable key installed, a download that
# does not parse, no digest named, a launcher that is a link) is
# state failed, after which the server does not offer that version again until
# someone asks from Screens. One that may pass (the download of the launcher or its
# signature failing or timing out, a server with no signature to give yet) is
# state retrying with the reason as its detail, and the download is not
# tried again until retryAfter: 30 minutes after the first, doubling each time in
# a row up to 6 hours, starting over on success or on a new target. The check
# still goes to the server meanwhile, so this PC stays listed.
#
# Every request goes to the server itself, which never answers one with a
# redirect, so -MaximumRedirection 0 refuses one: nothing on the way can send a
# download elsewhere, or down to http. A refused download is retried like a failed
# one.
#
# Which server: only `update-from` beside this script, in Program Files. This runs
# as SYSTEM, and an older install's state folder lets any user create files, so
# nothing there decides which server SYSTEM trusts. The installer writes update-from from the
# address it downloaded from, which STAGE_SERVER sets when the PC is pinned.
#
# Its own record of what it last did is status.json beside this script: state
# (idle, updated, retrying or failed), target (the digest that state is about), detail (why
# it failed), answer (the last reason the server gave, or "unreachable", so the
# log says a thing once), at (when it updated, UTC unix seconds: a check more than
# a day later reports idle, since "takes effect at the next sign-in" is not true
# for good), and retryAfter and failures (the backoff above). The log is
# kiosk-update.log beside this script, not in
# the state folder: SYSTEM writes it, and a standard user could leave a link in an
# older install's state folder for SYSTEM to write through. One line for each change of the
# server's reason or of the outcome, never one every five minutes.
#
# Test hook, not for use on a PC: STAGE_KIOSK_TEST_ROOT replaces both
# %ProgramData%\StageUtility and %ProgramFiles%\StageUtility with folders under
# it (ProgramData\StageUtility and ProgramFiles\StageUtility), so the tests can run
# this under pwsh on macOS or Linux against a fake server.
#
# Plain ASCII with no byte-order mark, and it runs under Windows PowerShell 5.1 as
# well as pwsh. See scripts/lint-powershell.ps1.
$ErrorActionPreference = 'Stop'

if ($env:STAGE_KIOSK_TEST_ROOT) {
  $StateDir = Join-Path (Join-Path $env:STAGE_KIOSK_TEST_ROOT 'ProgramData') 'StageUtility'
  $AppDir   = Join-Path (Join-Path $env:STAGE_KIOSK_TEST_ROOT 'ProgramFiles') 'StageUtility'
} else {
  # ProgramW6432 is the real Program Files even from a 32-bit PowerShell, where
  # ProgramFiles names the x86 one.
  $programFiles = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
  $StateDir = Join-Path $env:ProgramData 'StageUtility'
  $AppDir   = Join-Path $programFiles 'StageUtility'
}
$Launcher   = Join-Path $StateDir 'kiosk.ps1'
$StatusFile = Join-Path $AppDir 'status.json'
$LogFile    = Join-Path $AppDir 'kiosk-update.log'
$KeyFile    = Join-Path $AppDir 'release-signing.pub.xml'
$Utf8       = New-Object System.Text.UTF8Encoding $false
# Owners and ACLs are Windows'; the tests that run this under pwsh elsewhere have none.
$OnWindows  = [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT
$SystemSid  = 'S-1-5-18'
$AdminsSid  = 'S-1-5-32-544'
# The rights that let an account change a file or folder, or what is in it: write
# data or add a file, append or add a folder, write extended attributes, delete a
# child, write attributes, delete, change permissions, take ownership, and the
# generic all and write bits an inherit-only ACE can carry.
$WriteMask  = [int64]0x500D0156

# One line in the log, and on the console for a person running this by hand. Only
# called where the output is not a return value.
function Write-UpdateLog([string]$Text) {
  $line = '{0} [helper-update] {1}' -f [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ'), ($Text -replace '[\r\n]+', ' ')
  New-Item -ItemType Directory -Force -Path (Split-Path $LogFile) | Out-Null
  [IO.File]::AppendAllText($LogFile, $line + "`n", $Utf8)
  Write-Output $line
}

# What this updater last did. A file that is missing or not JSON reads as idle.
function Read-Status {
  $status = @{ state = 'idle'; target = ''; detail = ''; answer = ''; at = [long]0; retryAfter = [long]0; failures = [long]0 }
  if (-not (Test-Path -LiteralPath $StatusFile)) { return $status }
  $saved = Get-Content -LiteralPath $StatusFile -Raw | ConvertFrom-Json -ErrorAction SilentlyContinue
  if (-not $saved) { return $status }
  foreach ($key in @($status.Keys)) {
    $value = $saved.$key
    if ($status[$key] -is [string]) {
      if ($value -is [string]) { $status[$key] = $value }
    } elseif ($value -is [int] -or $value -is [long] -or $value -is [double] -or $value -is [decimal]) {
      $status[$key] = [long]$value
    }
  }
  return $status
}

# Seconds since 1970, UTC: the clock the status file and the backoff are kept in.
function Get-UnixNow { return [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() }

function Write-Status([string]$State, [string]$Target, [string]$Detail, [string]$Answer, [long]$At = 0, [long]$RetryAfter = 0, [long]$Failures = 0) {
  $cut = { param($s, $n) $one = $s -replace '[\r\n]+', ' '; if ($one.Length -gt $n) { $one.Substring(0, $n) } else { $one } }
  New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
  $json = [ordered]@{
    state  = $State
    target = $Target
    detail = (& $cut $Detail 200)
    answer = (& $cut $Answer 300)
    at         = $At
    retryAfter = $RetryAfter
    failures   = $Failures
  } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($StatusFile, $json, $Utf8)
}

# A server root and nothing else: the same pattern as is_origin in install-macos.sh
# and $OriginPattern in install-windows.ps1, the shape HOST_RE in
# main/services/kiosk-installer-origin.ts admits (scripts/origin-shape.test.ts).
$OriginPattern = '^https?://([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|\[[0-9A-Fa-f:.]{2,45}\])(:[0-9]{1,5})?$'

function Read-Origin([string]$File) {
  if (-not (Test-Path -LiteralPath $File)) { return '' }
  $text = ([string](Get-Content -LiteralPath $File -Raw)).Trim().TrimEnd('/')
  if ($text -match $OriginPattern) { return $text }
  return ''
}

# Record this check's answer (the server's reason, or why there was none) and say
# it only when it differs from the last one: a check every five minutes must not
# be a log line every five minutes.
function Write-Answer($Status, [string]$Answer, [string]$Message) {
  if ($Status.answer -ne $Answer) { Write-UpdateLog $Message }
  Write-Status -State $Status.state -Target $Status.target -Detail $Status.detail -Answer $Answer `
    -At $Status.at -RetryAfter $Status.retryAfter -Failures $Status.failures
}

# Ask the server what to do with the launcher whose digest is $Have.
function Invoke-Check([string]$Origin, [string]$Have, [string]$Machine, $Status) {
  $pairs = [ordered]@{
    machine  = $Machine
    platform = 'windows'
    have     = $Have
    host     = $env:COMPUTERNAME
    state    = $Status.state
    target   = $Status.target
    detail   = $Status.detail
    # When it happened: the server tells a new failure from the same one again by
    # this, so one Try again is one retry.
    at       = $Status.at
  }
  $query = ($pairs.Keys | ForEach-Object { '{0}={1}' -f $_, [uri]::EscapeDataString([string]$pairs[$_]) }) -join '&'
  $response = Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 30 -Uri "$Origin/api/machine-updates/check?$query"
  return ($response.Content | ConvertFrom-Json)
}

# The release signing key the installer left in Program Files, or a throw: without
# it nothing can be verified, and nothing is installed unverified.
function Read-SigningKey {
  $rsa = [Security.Cryptography.RSA]::Create()
  try {
    if (-not (Test-Path -LiteralPath $KeyFile -PathType Leaf)) { throw 'no key file' }
    $rsa.FromXmlString([IO.File]::ReadAllText($KeyFile))
    if ($rsa.KeySize -ne 3072) { throw "a $($rsa.KeySize)-bit key" }
  } catch {
    $rsa.Dispose()
    throw "signature not checked: no readable release signing key is installed ($KeyFile); run the installer again"
  }
  return $rsa
}

# Whether the release's signature in $Signature is over the bytes in $File. A
# signature that is not one at all (the wrong length, say) is invalid, not an error.
function Test-ReleaseSignature($Key, [string]$File, [string]$Signature) {
  try {
    return $Key.VerifyData([IO.File]::ReadAllBytes($File), [IO.File]::ReadAllBytes($Signature),
      [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
  } catch [Security.Cryptography.CryptographicException] {
    return $false
  }
}

# Why kiosk.ps1 must not be written where it is, or '' when it may: an owner that
# is not SYSTEM or Administrators, or an ACE letting any other account change the
# state folder or the file; or anything in the folder that is a link, or that
# another account owns, which it made or can still change. The installer's
# Test-StateDirLocked refuses the same, so running it again, as this asks, locks the
# folder. Not fixed here: the folder is the installer's to lock, and SYSTEM tidying
# a folder somebody else could write would adopt whatever they left in it.
function Get-StateDirProblem {
  if (-not $OnWindows) { return '' }
  foreach ($child in @(Get-ChildItem -LiteralPath $StateDir -Force)) {
    if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { return "$($child.FullName) is a link" }
    $owner = (Get-Acl -LiteralPath $child.FullName).GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($owner -notin @($SystemSid, $AdminsSid)) { return "$($child.FullName) is owned by $owner" }
  }
  foreach ($path in @($StateDir, $Launcher)) {
    $acl = Get-Acl -LiteralPath $path
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($owner -notin @($SystemSid, $AdminsSid)) { return "$path is owned by $owner" }
    # Every ACE, conditional (callback) ones included: Windows PowerShell lists
    # those too, as plain allow and deny rules (scripts/test-windows-acl.ps1, case K).
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -in @($SystemSid, $AdminsSid)) { continue }
      if ([int64]$rule.FileSystemRights -band $WriteMask) { return "$path is writable by $($rule.IdentityReference.Value)" }
    }
  }
  return ''
}

# Replace the launcher with the one the server serves, or throw why not: a
# System.Net.WebException when the download of the launcher or its signature
# failed, anything else when what arrived was refused. The old kiosk.ps1 is not
# touched until the new one has been downloaded, matched the digest the server
# named, verified against the installed key, and parsed.
function Install-NewLauncher([string]$Origin, [string]$Want) {
  if ($Want -notmatch '^[0-9a-f]{64}$') { throw 'the server said to update but did not name a SHA-256 for the new launcher' }
  $item = Get-Item -LiteralPath $Launcher -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "$Launcher is a link, not a file, and is not replaced"
  }
  $problem = Get-StateDirProblem
  if ($problem) { throw "not replaced: $problem; run the installer again to lock it" }
  $key = Read-SigningKey
  $id = [guid]::NewGuid().ToString('N')
  $temp = Join-Path $AppDir ('kiosk-windows.{0}.tmp' -f $id)
  $sigTemp = Join-Path $AppDir ('kiosk-windows.{0}.sig.tmp' -f $id)
  try {
    # -OutFile writes the bytes exactly as served, which the digest is over.
    try {
      Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 30 -Uri "$Origin/kiosk/kiosk-windows.ps1" -OutFile $temp
    } catch {
      # A WebException is what the caller reads as "may pass, try later"; every
      # other throw from here is a launcher that would be refused again.
      throw (New-Object System.Net.WebException $_.Exception.Message)
    }
    $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $temp).Hash.ToLowerInvariant()
    # Short enough that the whole of it fits in the 200 characters the server keeps.
    if ($got -ne $Want) { throw "the download has SHA-256 $got, expected $Want" }
    try {
      Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 30 -Uri "$Origin/kiosk/kiosk-windows.ps1.sig" -OutFile $sigTemp
    } catch {
      # Retried later, like a failed download: a server that cannot reach the
      # release yet may have it next time.
      throw (New-Object System.Net.WebException "signature missing: $($_.Exception.Message)")
    }
    if (-not (Test-ReleaseSignature -Key $key -File $temp -Signature $sigTemp)) {
      throw 'signature invalid: kiosk-windows.ps1.sig does not verify against the release signing key installed on this PC'
    }
    Write-UpdateLog 'signature valid: kiosk-windows.ps1.sig, against the release signing key installed on this PC'
    $tokens = $null
    $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($temp, [ref]$tokens, [ref]$errors)
    if ($errors -and $errors.Count -gt 0) { throw "the launcher downloaded from $Origin does not parse: $($errors[0].Message)" }
    Move-Item -Force -LiteralPath $temp -Destination $Launcher
    if ($OnWindows) {
      # Moved, it kept the ACL of the Program Files folder it was staged in.
      foreach ($acl in @(@('/setowner', "*$AdminsSid"), @('/reset'))) {
        $out = & icacls.exe $Launcher @acl /Q 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) { throw "kiosk.ps1 was replaced, but icacls $($acl -join ' ') on it failed: $($out.Trim())" }
      }
    }
  } finally {
    $key.Dispose()
    foreach ($leftover in @($temp, $sigTemp)) {
      if (Test-Path -LiteralPath $leftover) { Remove-Item -Force -LiteralPath $leftover }
    }
  }
}

function Invoke-Updater {
  $status = Read-Status
  # "Takes effect at the next sign-in" stops being news after a day.
  if ($status.state -eq 'updated' -and (Get-UnixNow) - $status.at -gt 86400) {
    $status.state = 'idle'
    $status.detail = ''
  }
  $idFile = Join-Path $StateDir 'device-id'
  if (-not (Test-Path -LiteralPath $idFile) -or -not (Test-Path -LiteralPath $Launcher)) {
    Write-Answer -Status $status -Answer 'not-installed' -Message "there is no device id or kiosk.ps1 in $StateDir, so there is nothing to update; run the installer again"
    return
  }
  $machine = ([string](Get-Content -LiteralPath $idFile -Raw)).Trim()
  $have = (Get-FileHash -Algorithm SHA256 -LiteralPath $Launcher).Hash.ToLowerInvariant()

  $origin = Read-Origin -File (Join-Path $AppDir 'update-from')
  if (-not $origin) {
    Write-Answer -Status $status -Answer 'no-server' -Message "there is no server to ask: no update-from in $AppDir; run the installer again"
    return
  }

  try {
    $answer = Invoke-Check -Origin $origin -Have $have -Machine $machine -Status $status
  } catch {
    Write-Answer -Status $status -Answer 'unreachable' -Message "$origin did not answer the update check ($($_.Exception.Message)); trying again in five minutes"
    return
  }
  $reason = [string]$answer.reason
  # A download that was waiting to be retried is moot once the launcher is the server's.
  if ($status.state -eq 'retrying' -and $answer.version -eq $have) {
    $status.state = 'idle'
    $status.detail = ''
    $status.target = ''
    $status.failures = [long]0
    $status.retryAfter = [long]0
  }
  Write-Answer -Status $status -Answer $reason -Message "${origin}: $reason"
  if ($answer.update -ne $true) { return }

  # For a Windows kiosk the server's version is the digest of its launcher.
  $want = [string]$answer.version
  # A download that failed for a reason that may pass is not tried again until its time.
  if ($status.target -eq $want -and (Get-UnixNow) -lt $status.retryAfter) { return }
  Write-UpdateLog "updating the launcher from $($have.Substring(0, 12)) to $($want.Substring(0, [Math]::Min(12, $want.Length))), from $origin"
  try {
    Install-NewLauncher -Origin $origin -Want $want
  } catch {
    $why = $_.Exception.Message
    if ($_.Exception -is [System.Net.WebException]) {
      # 30 minutes, doubling for each failure in a row for this launcher, up to 6 hours.
      $failures = if ($status.target -eq $want) { $status.failures + 1 } else { [long]1 }
      $delay = [Math]::Min(1800 * [Math]::Pow(2, [Math]::Min($failures - 1, 10)), 21600)
      $retryAfter = (Get-UnixNow) + [long]$delay
      Write-Status -State 'retrying' -Target $want -Detail $why -Answer $reason -At (Get-UnixNow) -RetryAfter $retryAfter -Failures $failures
      $when = [DateTimeOffset]::FromUnixTimeSeconds($retryAfter).ToString('HH:mm')
      Write-UpdateLog "could not download the launcher or its signature ($why); trying again after $when UTC"
      return
    }
    Write-Status -State 'failed' -Target $want -Detail $why -Answer $reason -At (Get-UnixNow)
    Write-UpdateLog "the update to $want failed: $why. kiosk.ps1 is unchanged, and it is not tried again until someone asks from Screens."
    return
  }
  Write-Status -State 'updated' -Target $want -Detail '' -Answer $reason -At (Get-UnixNow)
  Write-UpdateLog 'updated kiosk.ps1; the new launcher runs at the next sign-in or when the browser exits'
}

try {
  Invoke-Updater
} catch {
  # Not something the server's answer explains: say it, and fail the task so
  # Task Scheduler shows it.
  Write-UpdateLog "the updater stopped: $($_.Exception.Message)"
  exit 1
}
