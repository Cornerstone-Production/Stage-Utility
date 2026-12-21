# Turn this PC into a Stage Utility display.
#
#   irm http://<server>/kiosk/install-windows.ps1 | iex
#
# Best-effort, and honestly so: Windows is a general-purpose machine that sleeps,
# locks and reboots for updates on its own schedule. For a permanent wall screen a
# purpose-built Pi is the right tool. This is for a PC already sitting at FOH.
#
# What it needs from you, once:
#   * automatic login for this account (netplwiz)
#   * Power & sleep -> Screen and Sleep both set to Never
#
# Run in an ELEVATED PowerShell: the device id lives in ProgramData so that
# clearing a browser profile, or the user profile, cannot cost you a claim.
#
# That folder, %ProgramData%\StageUtility, holds the device's token and the
# launcher the logon task runs, so it is locked to SYSTEM and Administrators, with
# read for the account installing (the one the logon task runs as). One already
# there that is not locked that way is moved aside to StageUtility.old-<guid>, and
# only its device id and token are carried over. The launcher writes only to that
# account's own %LOCALAPPDATA%\StageUtility (its server binding, the browser
# profile, its log).
#
# The launcher (kiosk-windows.ps1) and an updater task (kiosk-update-windows.ps1) are
# downloaded from the server this was fetched from, so the launcher follows the
# server's version, with the release signing key the updater verifies every new
# launcher against. From a copy that was not fetched from a server, say where to
# download from:  $env:STAGE_DOWNLOAD_FROM = 'http://<server>:<port>'
#
# A PC that already has the release signing key keeps it when this runs again. To
# take the server's in its place (rotating the key):
#   $env:STAGE_REPLACE_SIGNING_KEY = '1'

$ErrorActionPreference = 'Stop'

# The server stamps its own address over this line when it sends the installer, so
# the launcher and the updater can be downloaded from it. Empty when the file did
# not come from a server.
$FetchedFrom = ''

$StateDir = Join-Path $env:ProgramData 'StageUtility'
# ProgramW6432 is the real Program Files even from a 32-bit PowerShell.
$ProgramFiles = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
$AppDir   = Join-Path $ProgramFiles 'StageUtility'
$Port     = if ($env:STAGE_KIOSK_PORT) { [int]$env:STAGE_KIOSK_PORT } else { 8789 }
$Server   = $env:STAGE_SERVER

# Where the launcher and the updater are downloaded from, best first, and so the
# server the updater asks from then on: STAGE_DOWNLOAD_FROM (which does not pin the
# PC), the server this PC is pinned to as it is installed (STAGE_SERVER), the server
# this installer came from, the server it is already pinned to.
# A server root and nothing else: the same pattern as kiosk-update-windows.ps1's
# and is_origin in install-macos.sh (scripts/origin-shape.test.ts).
$OriginPattern = '^https?://([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|\[[0-9A-Fa-f:.]{2,45}\])(:[0-9]{1,5})?$'

function Get-DownloadOrigin {
  $pinned = Join-Path $StateDir 'server'
  $candidates = @($env:STAGE_DOWNLOAD_FROM, $env:STAGE_SERVER, $FetchedFrom)
  if (Test-Path -LiteralPath $pinned) { $candidates += ([string](Get-Content -LiteralPath $pinned -Raw)).Trim() }
  foreach ($candidate in $candidates) {
    if (-not $candidate) { continue }
    $origin = $candidate.Trim().TrimEnd('/')
    # A server root, the shape kiosk-update-windows.ps1 and the server's HOST_RE
    # admit: anything else is refused here rather than downloaded from.
    if ($origin -notmatch $OriginPattern) {
      throw "$origin is not a server address (http://<host>:<port>, nothing after it)"
    }
    return $origin
  }
  return ''
}

# Every download is from the server itself, which never answers one with a
# redirect: -MaximumRedirection 0 refuses one (Windows PowerShell and pwsh both
# throw), so nothing on the way can send a download elsewhere, or down to http.
#
# One script from the server, parsed before it replaces anything. With an $Accept
# block, it is given the download's SHA-256 first and throws to refuse the file.
# It is staged in Program Files, under a name nobody could have guessed, never
# beside $To: a state folder an older installer left lets any user create files,
# and one who pre-created the staging file would still own it after it was moved
# into place.
function Save-KioskScript([string]$From, [string]$Name, [string]$To, [scriptblock]$Accept = $null) {
  New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
  $temp = Join-Path $AppDir ('{0}.{1}.tmp' -f $Name, [guid]::NewGuid().ToString('N'))
  try {
    Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 60 -Uri "$From/kiosk/$Name" -OutFile $temp
    if ($Accept) { & $Accept (Get-FileHash -Algorithm SHA256 -LiteralPath $temp).Hash.ToLowerInvariant() }
    $tokens = $null
    $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($temp, [ref]$tokens, [ref]$errors)
    if ($errors -and $errors.Count -gt 0) { throw "$Name from $From does not parse: $($errors[0].Message)" }
    Move-Item -Force -LiteralPath $temp -Destination $To
  } finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -Force -LiteralPath $temp }
  }
}

# The launcher, held to the same standard as an update: the download must have the
# SHA-256 the server names for it in GET /api/machine-updates/check, the check the
# updater makes. The check is made about the file that was downloaded (that digest
# is what this PC will have), so the server lists the PC with the launcher it is
# about to run, and the digest is read whatever the answer says about updating: the
# operator's switch holds updates, not a first install. Nothing is installed
# without a digest, so a server that does not answer is a launcher not installed.
# This check lists the PC in Screens, and the updater's first check replaces it.
function Install-Launcher([string]$From, [string]$Machine, [string]$To) {
  $accept = {
    param([string]$Got)
    $query = 'machine={0}&platform=windows&have={1}&host={2}' -f [uri]::EscapeDataString($Machine), $Got, [uri]::EscapeDataString([string]$env:COMPUTERNAME)
    $answer = (Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 30 -Uri "$From/api/machine-updates/check?$query").Content | ConvertFrom-Json
    $want = [string]$answer.version
    if ($want -notmatch '^[0-9a-f]{64}$') { throw "$From did not name a SHA-256 for the launcher" }
    if ($Got -ne $want) { throw "kiosk-windows.ps1 from $From has SHA-256 $Got, expected $want" }
  }.GetNewClosure()
  Save-KioskScript -From $From -Name 'kiosk-windows.ps1' -To $To -Accept $accept
}

# Whether this is what the updater verifies with: .NET's <RSAKeyValue> of a
# 3072-bit RSA key.
function Test-SigningKeyXml([string]$Xml) {
  $rsa = [Security.Cryptography.RSA]::Create()
  try {
    $rsa.FromXmlString($Xml)
    return $rsa.KeySize -eq 3072
  } catch {
    return $false
  } finally {
    $rsa.Dispose()
  }
}

# The release signing key the updater checks every launcher's signature against,
# in Program Files beside the updater. The updater never fetches one. A PC that
# already has one keeps it, so this installer run again does not take the server's
# (an installer fetched from a server that is not trusted is that server's to
# write, and is a first install's trust again); $env:STAGE_REPLACE_SIGNING_KEY = '1'
# takes the server's in its place,
# for rotating the key. Otherwise, on a first install, it is the server's: the one
# time the server is trusted with it. Refused unless .NET reads it as a 3072-bit
# RSA key.
function Save-SigningKey([string]$From) {
  $to = Join-Path $AppDir 'release-signing.pub.xml'
  if ((Test-Path -LiteralPath $to) -and $env:STAGE_REPLACE_SIGNING_KEY -ne '1') {
    # Held to what the updater will need of it, so a broken key is said now rather
    # than at the first update.
    if (-not (Test-SigningKeyXml -Xml ([IO.File]::ReadAllText($to)))) {
      throw "the release signing key installed at $to is not a 3072-bit RSA key. To take the server's in its place, set `$env:STAGE_REPLACE_SIGNING_KEY = '1' and run the installer again."
    }
    # Not Write-Output: Install-Updater's output is its answer, and '' means installed.
    Write-Information -InformationAction Continue "    keeping the release signing key already installed ($to); set STAGE_REPLACE_SIGNING_KEY=1 to take the server's"
    return
  }
  $temp = Join-Path $AppDir ('release-signing.{0}.tmp' -f [guid]::NewGuid().ToString('N'))
  try {
    Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 60 -Uri "$From/kiosk/release-signing.pub.xml" -OutFile $temp
    if (-not (Test-SigningKeyXml -Xml ([IO.File]::ReadAllText($temp)))) {
      throw "the release signing key from $From is not a 3072-bit RSA key"
    }
    Move-Item -Force -LiteralPath $temp -Destination $to
  } finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -Force -LiteralPath $temp }
  }
}

# icacls with these arguments, or a throw with what it said.
function Invoke-AclCommand([string[]]$Arguments) {
  $out = & icacls.exe @Arguments 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { throw "icacls $($Arguments -join ' ') failed: $($out.Trim())" }
}

$SystemSid = 'S-1-5-18'
$AdminsSid = 'S-1-5-32-544'
# The account installing: the logon task below runs the launcher as it.
$KioskSid  = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
# The rights that let an account change a folder or what is in it: write data or
# add a file, append or add a folder, write extended attributes, delete a child,
# write attributes, delete, change permissions, take ownership, and the generic
# all and write bits an inherit-only ACE can carry.
$WriteMask = [int64]0x500D0156
# The shapes this installer writes a device id and a token in, and a server's id
# (bound-to) is in: what is carried over from a folder moved aside must match.
$IdPattern    = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
$TokenPattern = '^[0-9a-f]{48}$'

# Whether the state folder is exactly as Protect-StateDir leaves it: owned by SYSTEM
# or Administrators, inheriting nothing, no ACE but SYSTEM's, Administrators' and
# read for the account installing, and nothing in it that is a link or that another
# account owns. Then nobody else could have put anything in it, and it is kept where
# it is. The updater refuses the same things (Get-StateDirProblem), so the reinstall
# its refusal asks for is one that moves the folder aside.
function Test-StateDirLocked {
  $acl = Get-Acl -LiteralPath $StateDir
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($SystemSid, $AdminsSid)) { return $false }
  if (-not $acl.AreAccessRulesProtected) { return $false }
  # Every ACE, conditional (callback) ones included: Windows PowerShell lists those
  # too, as plain allow and deny rules (scripts/test-windows-acl.ps1, case P).
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    $sid = $rule.IdentityReference.Value
    if ($sid -in @($SystemSid, $AdminsSid)) { continue }
    if ($rule.AccessControlType -eq 'Allow' -and $sid -eq $KioskSid -and -not ([int64]$rule.FileSystemRights -band $WriteMask)) { continue }
    return $false
  }
  # A file another account owns is one it made, or can still change, whatever the
  # folder's ACL says now. Get-Acl follows a link, so a link is refused unread.
  foreach ($child in @(Get-ChildItem -LiteralPath $StateDir -Force)) {
    if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
    if ((Get-Acl -LiteralPath $child.FullName).GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($SystemSid, $AdminsSid)) { return $false }
  }
  return $true
}

# Throws when $Path is a link: what is read from it, or written to it, would be
# wherever the link points.
function Assert-NotLink([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "$Path is a junction or symbolic link (a link), not the folder that was moved there, so nothing is read from it. Look at it, remove it, and run this again."
  }
}

# $Name from the folder moved aside, or '' unless it is a plain file (not a link)
# owned by one of $Owners and matching $Pattern. A token another account wrote is
# one that account knows.
function Read-CarriedFile([string]$Dir, [string]$Name, [string]$Pattern, [string[]]$Owners) {
  Assert-NotLink $Dir
  $file = Join-Path $Dir $Name
  $item = Get-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
  if (-not $item -or $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return '' }
  if ((Get-Acl -LiteralPath $file).GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $Owners) { return '' }
  $text = [IO.File]::ReadAllText($file).Trim()
  if ($text -cmatch $Pattern) { return $text }
  return ''
}

# The kiosk browser an older launcher ran from the state folder holds files open in
# it, and a folder with open files cannot be moved: stop that browser, and the
# logon task that would start it again (registering it below enables it).
function Close-KioskBrowser {
  if (Get-ScheduledTask -TaskName 'StageUtilityKiosk' -ErrorAction SilentlyContinue) {
    Disable-ScheduledTask -TaskName 'StageUtilityKiosk' | Out-Null
    $script:KioskTaskDisabled = $true
  }
  $profileDir = Join-Path $StateDir 'browser'
  foreach ($process in @(Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe' OR Name = 'msedge.exe'")) {
    if ($process.CommandLine -and $process.CommandLine.Contains($profileDir)) {
      Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
    }
  }
}

# The logon task enabled again, when Close-KioskBrowser disabled it: called as the
# installer ends, however it ends.
function Enable-KioskTask {
  if (Get-ScheduledTask -TaskName 'StageUtilityKiosk' -ErrorAction SilentlyContinue) {
    Enable-ScheduledTask -TaskName 'StageUtilityKiosk' | Out-Null
  }
}

# $Dir owned by Administrators, and its whole DACL replaced in one step by $Aces
# (SDDL ACE strings), protected so it inherits nothing. One step: /reset would let
# ProgramData's ACEs in (Users may read, and create files) until the next call, and
# /inheritance:r with /grant:r leaves other explicit ACEs, conditional ones
# included, which /remove does not reach. icacls /restore sets the DACL as
# written, from a file staged in Program Files under a name nobody could have
# guessed, as Save-KioskScript stages a download: only an administrator can write
# there. /L: on a link, the link itself, never what it points to.
function Lock-Folder([string]$Dir, [string[]]$Aces) {
  Invoke-AclCommand -Arguments @($Dir, '/setowner', "*$AdminsSid", '/L', '/Q')
  New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
  $aclFile = Join-Path $AppDir ('acl.{0}.tmp' -f [guid]::NewGuid().ToString('N'))
  try {
    [IO.File]::WriteAllText($aclFile, ((Split-Path -Leaf $Dir) + "`r`nD:P" + ($Aces -join '') + "`r`n"), [Text.Encoding]::Unicode)
    Invoke-AclCommand -Arguments @((Split-Path -Parent $Dir), '/restore', $aclFile, '/L', '/Q')
  } finally {
    if (Test-Path -LiteralPath $aclFile) { Remove-Item -LiteralPath $aclFile -Force }
  }
}

# The old state folder, moved to $To. Its own function so that the Windows CI check
# can swap the folder for a junction the moment it is moved (scripts/test-windows-acl.ps1,
# case N).
function Move-StateDirAside([string]$From, [string]$To) {
  [IO.Directory]::Move($From, $To)
}

# The state folder holds the device's token and the launcher the logon task runs.
# Made here, before anything is read from it or written to it: owned by
# Administrators, inheriting nothing, SYSTEM and Administrators full control, and
# read for the account installing, since the launcher runs as it at sign-in (under
# UAC that account's Administrators membership does not count for the task, so it
# is named). Nobody else can read the token, or add a file.
#
# A folder already there that is not exactly that (an older installer's, which let
# any user add files and links, one another account made first, one whose ACL was
# changed) is moved aside whole, to StageUtility.old-<guid> beside it, and a new one
# is made and locked before anything is written in it. Only the device id and the token are carried over,
# and only as plain files an administrator wrote in the shapes this installer writes
# them; the server binding goes to the launcher's own folder. Nothing else in the
# old folder is read: not a launcher, a server address, a link. A state folder that
# is itself a link is refused, since moving it would leave whatever it points to.
function Protect-StateDir {
  $aside = ''
  $asideWasAdmins = $false
  $existing = Get-Item -LiteralPath $StateDir -Force -ErrorAction SilentlyContinue
  if ($existing) {
    if ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw "$StateDir is not a folder but a junction or symbolic link (a link). Remove the link (Remove-Item '$StateDir', which leaves what it points to) and run this again."
    }
    if (-not $existing.PSIsContainer) {
      throw "$StateDir is a file, not a folder. Look at it, remove it, and run this again."
    }
    if (-not (Test-StateDirLocked)) {
      Close-KioskBrowser
      $asideWasAdmins = (Get-Acl -LiteralPath $StateDir).GetOwner([Security.Principal.SecurityIdentifier]).Value -in @($SystemSid, $AdminsSid)
      $aside = '{0}.old-{1}' -f $StateDir, [guid]::NewGuid().ToString('N')
      try {
        Move-StateDirAside -From $StateDir -To $aside
      } catch {
        # The old install stays as it was, and the logon task is enabled again as
        # this installer ends, so the screen comes back with it.
        throw "could not move $StateDir aside to $aside ($($_.Exception.Message)); the kiosk runs from it again. Close whatever has a file open in it (a console in it, say) and run this again."
      }
      Write-Output "    moved the old state folder aside to $aside; it is not used again, and once this screen works it can be deleted"
    }
  }
  if ($aside) {
    # The folder moved aside still holds the token, and the old browser profile's
    # history the enroll URL with it, under whatever ACL it had, which an older
    # installer left readable (and some, writable) by every user. Locked first,
    # before anything is read from it, so nobody else can rename it and put a
    # link in its place; then checked that it is not one already. Only when an
    # administrator owned it: another account that made the folder could read
    # everything in it all along, and as its owner could change any ACL put on
    # it, so locking it would prove nothing.
    if ($asideWasAdmins) {
      Lock-Folder -Dir $aside -Aces @("(A;OICI;FA;;;$SystemSid)", "(A;OICI;FA;;;$AdminsSid)")
    } else {
      Write-Output "    the old state folder was made by another account, which could read everything in it, so it is left as it is and its token is not kept"
    }
    Assert-NotLink $aside
  }
  $fresh = -not (Test-Path -LiteralPath $StateDir)
  # One there now that was not there when this looked, or that was moved aside, was
  # made by somebody else in that moment: a folder of theirs, or a link to anywhere,
  # that the token would be written into.
  if (-not $fresh -and (-not $existing -or $aside)) {
    throw "$StateDir was made by something else while this ran. Look at it, remove it, and run this again."
  }
  # Without -Force: a folder somebody made in the moment since the move is an error.
  if ($fresh) { New-Item -ItemType Directory -Path $StateDir | Out-Null }
  # Full control for SYSTEM and Administrators, and read and execute (0x1200a9) for
  # the account installing; installed as SYSTEM, say by a management tool, there is
  # no other account to name.
  $aces = @("(A;OICI;FA;;;$SystemSid)", "(A;OICI;FA;;;$AdminsSid)")
  if ($KioskSid -notin @($SystemSid, $AdminsSid)) { $aces += "(A;OICI;0x1200a9;;;$KioskSid)" }
  Lock-Folder -Dir $StateDir -Aces $aces
  # Anything that appeared between making the folder and locking it was not ours.
  if ($fresh -and @(Get-ChildItem -LiteralPath $StateDir -Force).Count -gt 0) {
    throw "something was created in $StateDir while it was being made. Look at it, remove the folder, and run this again."
  }
  if (-not $aside) { return }

  foreach ($name in @('device-id', 'token')) {
    $pattern = if ($name -eq 'token') { $TokenPattern } else { $IdPattern }
    # Never a token from a folder another account made, whoever wrote the file:
    # that account could read it, so it is replaced, and the end of the run says
    # how to make the server forget the old one.
    if ($name -eq 'token' -and -not $asideWasAdmins) {
      if (Test-Path -LiteralPath (Join-Path $aside $name)) { $script:TokenReplaced = $true }
      continue
    }
    $value = Read-CarriedFile -Dir $aside -Name $name -Pattern $pattern -Owners @($SystemSid, $AdminsSid)
    if ($value) {
      [IO.File]::WriteAllText((Join-Path $StateDir $name), $value)
    } elseif (Test-Path -LiteralPath (Join-Path $aside $name)) {
      Write-Output "    not carrying over $name from the old folder (not a file an administrator wrote in the expected shape); a new one is made"
      if ($name -eq 'token') { $script:TokenReplaced = $true }
    }
  }
  # The token now lives in the state folder alone. Only from a folder this has
  # locked: in one another account owns, that account could have put a link
  # here since it was read.
  if ($asideWasAdmins -and (Read-CarriedFile -Dir $aside -Name 'token' -Pattern $TokenPattern -Owners @($SystemSid, $AdminsSid))) {
    Remove-Item -LiteralPath (Join-Path $aside 'token') -Force
  }
  # The server binding, to the launcher's own folder, where it writes it now; the
  # old launcher wrote it as the account installing. The new file is owned by
  # Administrators, since this runs elevated; the account can still change it,
  # because %LOCALAPPDATA% gives that account full control of what is made in it.
  $bound = Read-CarriedFile -Dir $aside -Name 'bound-to' -Pattern $IdPattern -Owners @($SystemSid, $AdminsSid, $KioskSid)
  $runDir = Join-Path $env:LOCALAPPDATA 'StageUtility'
  $newBound = Join-Path $runDir 'bound-to'
  if ($bound -and -not (Test-Path -LiteralPath $newBound)) {
    New-Item -ItemType Directory -Force -Path $runDir | Out-Null
    [IO.File]::WriteAllText($newBound, $bound)
  }
}

# The updater: a SYSTEM task, so its script is in Program Files, where only an
# administrator can write. Returns why it could not be installed, or '' when it was.
function Install-Updater([string]$From) {
  try {
    New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
    $updater = Join-Path $AppDir 'kiosk-update.ps1'
    Save-SigningKey -From $From
    Save-KioskScript -From $From -Name 'kiosk-update-windows.ps1' -To $updater
    [IO.File]::WriteAllText((Join-Path $AppDir 'update-from'), $From)
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
      -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$updater`""
    # No -RepetitionDuration: left out, it repeats for ever. TimeSpan.MaxValue, the
    # old way to say so, is refused by Task Scheduler on Windows 10 and later.
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
      -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
    Register-ScheduledTask -TaskName 'StageUtilityKioskUpdate' -Action $action -Trigger $trigger `
      -Principal $principal -Settings $settings -Force | Out-Null
    return ''
  } catch {
    return $_.Exception.Message
  }
}

$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()
           ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Error 'Run this in an elevated PowerShell - the device id lives in ProgramData.'
  exit 1
}

Write-Output '==> Installing the Stage Utility kiosk agent'
$KioskTaskDisabled = $false
$TokenReplaced = $false
# Whatever stops the install from here, an exit included, the logon task
# Close-KioskBrowser disabled is enabled again: on a failure the screen comes back
# on whatever install is left, rather than staying dark.
try {
  try {
    Protect-StateDir
  } catch {
    Write-Error $_.Exception.Message
    exit 1
  }

  # Only now: the pinned `server` file is one of the places it may download from, and
  # until the folder was checked, anybody could have written it.
  $Origin = Get-DownloadOrigin
  if (-not $Origin) {
    Write-Error 'This installer does not know which server to download from. Set STAGE_DOWNLOAD_FROM to its address (http://<server>:<port>) and run it again.'
    exit 1
  }

  # Generated ONCE. Re-running must never mint a new id, or this screen's binding
  # is orphaned and needs re-claiming.
  $IdFile = Join-Path $StateDir 'device-id'
  if (-not (Test-Path $IdFile)) { [guid]::NewGuid().ToString() | Set-Content -NoNewline $IdFile }

  # The device's own secret - pinned by the server the first time it is claimed.
  $TokenFile = Join-Path $StateDir 'token'
  if (-not (Test-Path $TokenFile)) {
    $bytes = New-Object byte[] 24
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    ($bytes | ForEach-Object { $_.ToString('x2') }) -join '' | Set-Content -NoNewline $TokenFile
  }
  if ($Server) { $Server | Set-Content -NoNewline (Join-Path $StateDir 'server') }
  Write-Output "    device id: $(Get-Content $IdFile)"

  # -- The launcher ------------------------------------------------------------
  # Downloaded from the server rather than written from this script, so the launcher
  # a PC runs is whatever the server has, and the updater below can replace it later.
  # The bytes are kept exactly as served: the server's digest of the file is what the
  # download is checked against, here and in the updater, and Set-Content would
  # re-encode it.
  $Launcher = Join-Path $StateDir 'kiosk.ps1'
  try {
    Install-Launcher -From $Origin -Machine (Get-Content $IdFile -Raw).Trim() -To $Launcher
  } catch {
    Write-Error "could not get the kiosk launcher from ${Origin}: $($_.Exception.Message) Set STAGE_DOWNLOAD_FROM to the server's address (http://<server>:<port>) and run this again."
    exit 1
  }
  # Moved from Program Files, it kept the ACL it was staged under: give it the state
  # folder's.
  Invoke-AclCommand -Arguments @($Launcher, '/setowner', "*$AdminsSid", '/Q')
  Invoke-AclCommand -Arguments @($Launcher, '/reset', '/Q')
  [IO.File]::WriteAllText((Join-Path $StateDir 'port'), "$Port")
  # Owned by Administrators whoever wrote them, as Test-StateDirLocked and the
  # updater require of everything in the folder: an elevated token's default owner
  # is Administrators, unless a policy makes it the account itself.
  foreach ($name in @('device-id', 'token', 'server', 'port')) {
    $file = Join-Path $StateDir $name
    if (Test-Path -LiteralPath $file) { Invoke-AclCommand -Arguments @($file, '/setowner', "*$AdminsSid", '/Q') }
  }

  # -- Survive a reboot, and a browser that dies ------------------------------
  # At logon, not at boot: this needs a desktop session to put a window on a
  # screen, which is why automatic login is a prerequisite.
  $action  = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Launcher`""
  # TWO triggers. -AtLogOn alone has no repetition, and -RestartCount only applies
  # when a task FAILS -- so a kiosk browser that somebody closed cleanly, or that
  # exited zero after a display change, was never relaunched, contrary to what the
  # comment above this block claimed. The minute repetition is what actually makes
  # it come back.
  $atLogon = New-ScheduledTaskTrigger -AtLogOn
  # No -RepetitionDuration, as for the updater's: it repeats for ever.
  $repeat  = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)

  # IgnoreNew, or the minute trigger stacks a second browser on top of the running
  # one every minute until the machine is unusable.
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)

  Register-ScheduledTask -TaskName 'StageUtilityKiosk' -Action $action `
    -Trigger @($atLogon, $repeat) -Settings $settings -Force | Out-Null

  # -- Keep the launcher on the server's version --------------------------------
  $updaterWhy = Install-Updater -From $Origin
  if ($updaterWhy) {
    Write-Warning "automatic launcher updates are NOT installed: $updaterWhy; run the installer again"
  } else {
    Write-Output "==> The launcher now follows $Origin's version: it is checked every five minutes,"
    Write-Output '    and a new one takes effect at the next sign-in.'
  }

  # Display sleep is the difference between a display and a black rectangle.
  powercfg /change monitor-timeout-ac 0  2>$null
  powercfg /change standby-timeout-ac 0  2>$null

  Write-Output ''
  Write-Output "==> Done. This screen is device $(Get-Content $IdFile)"
  Write-Output '    It starts at the next logon. Open Screens in Stage Utility and'
  Write-Output '    set it up under "Not set up yet".'
  Write-Output ''
  Write-Output '    Still to do by hand, once: enable automatic login (netplwiz).'
} finally {
  if ($KioskTaskDisabled) {
    Enable-KioskTask
  }
  # In finally so a run that fails after dropping the old token still says so:
  # the rerun finds a locked folder and has nothing left to warn about.
  if ($TokenReplaced) {
    Write-Output ''
    Write-Warning 'THIS SCREEN HAS A NEW TOKEN. The old one could not be kept: it was in a state folder another account made, or not a file this installer wrote. The server still accepts the old one: open Screens, Release this screen in its Screen settings, then set it up again when it appears under "Not set up yet".'
  }
}
