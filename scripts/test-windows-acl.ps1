# Who can read and write the Windows kiosk's files, checked on a real Windows PC.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-windows-acl.ps1
#
# NOT FOR A KIOSK PC. It installs the kiosk with the real install-windows.ps1,
# removes it again between cases, and creates and deletes a local account. CI runs
# it on a throwaway windows-latest runner, as an administrator
# (.github/workflows/kiosk-windows.yml).
#
# What the tests under pwsh on macOS and Linux cannot see: owners, ACLs, the
# scheduled tasks and SYSTEM. So this runs the installer against a stub server
# started here (the five paths the installer and the updater fetch), then reads the
# result with Get-Acl:
#
#   A. a state folder another account created first, with a launcher and a token
#      planted in it: the installer moves it aside and starts a locked one, keeps
#      neither, and leaves the folder moved aside to the account that owns it
#   B. a first install: %ProgramData%\StageUtility is SYSTEM, Administrators and
#      the installing account (read only), and nothing else; Program Files is
#      writable by administrators only
#   C. a reinstall over a folder an older installer left: it is moved aside and
#      locked to SYSTEM and Administrators, the device id and token are copied into
#      a locked one byte for byte and the token removed from the old one, bound-to
#      moves to the account's own folder
#   D. the SYSTEM updater task replaces the launcher, and the new one has the
#      folder's ACL rather than the one it was staged under
#   E. the updater refuses to write into a state folder a standard user can write
#   F. the installer, run again as that refusal says, moves the opened folder
#      aside, locks it (E's explicit Users ACE gone) and keeps the id and token
#   I. a reinstall over a folder that is still locked keeps it where it is
#   G. the launcher, under Windows PowerShell, exits 1 and logs without a token
#   H. a server address and a token a standard user planted in a folder an
#      administrator made are not used
#   L. links: a state folder that is itself a junction is refused; a junction and
#      a symbolic link inside one are moved aside, never followed
#   N. an old folder swapped for a link the moment it is moved aside is
#      refused, nothing is read through it, what it points to keeps its owner and
#      ACL, and the logon task is enabled again
#   P. a protected, administrator-owned folder that lets another account read it,
#      or carries a conditional ACE, is not taken as locked: it is moved aside and
#      locked, explicit ACEs and all
#   K. the updater refuses a state folder with a conditional ACE
#   Q. a bound-to another account owns is not carried over
#   R. a move that fails (a file held open in the old folder) enables the logon
#      task again
#   S. an install that stops later, after disabling the logon task (no server to
#      download from), enables it again
#   T. a token an administrator wrote, in a folder another account made, is not
#      carried over: a new one is made, and the run says to release the screen
#
# -InstallerPath runs another installer; -Mutation runs it with one guard cut out
# (see $Mutations), to show the cases that guard it fail; -Only runs the cases
# whose letters it names.
#
# The release signing key is made here, in memory, for this run: only its public
# half is written, for the installer to fetch. Every failure is collected and
# printed, and the script exits 1 if there was any.
#
# Plain ASCII with no byte-order mark, and it runs under Windows PowerShell 5.1, as
# the installer does. See scripts/lint-powershell.ps1.
param([int]$Port = 18788, [string]$InstallerPath = '', [string]$UpdaterPath = '', [string]$Mutation = '', [string[]]$Only = @())

$ErrorActionPreference = 'Stop'

# Beside scripts/kiosk, not in it: that folder is what the server serves and the
# release ships, and this is neither.
$Kiosk     = Join-Path $PSScriptRoot 'kiosk'
$StateDir  = Join-Path $env:ProgramData 'StageUtility'
$Pf        = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
$AppDir    = Join-Path $Pf 'StageUtility'
$LocalDir  = Join-Path $env:LOCALAPPDATA 'StageUtility'
$Me        = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$System    = 'S-1-5-18'
$Admins    = 'S-1-5-32-544'
$TrustedInstaller = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
$Hostile   = 'stagehostile'
$Served    = Join-Path ([IO.Path]::GetTempPath()) ('kiosk-acl-' + [guid]::NewGuid().ToString('N'))
$Failures  = New-Object 'System.Collections.Generic.List[string]'
if (-not $InstallerPath) { $InstallerPath = Join-Path $Kiosk 'install-windows.ps1' }
$Cases = @($Only)
# Each guard, and the lines that are it: cut out, the cases named after it fail.
$Mutations = @{
  'no-link-check'   = '(?m)^[ \t]*Assert-NotLink \$\w+\r?\n'                    # N
  'no-owner-check'  = '(?m)^.*-notin \$Owners\) \{ return .* \}\r?\n'           # Q
  'no-task-enable'  = '(?m)^[ \t]*Enable-KioskTask\r?\n'                          # N, R, S
  'no-link-flag'    = "'/L', "                                                    # N
  'no-dacl-restore' = '(?m)^[ \t]*Invoke-AclCommand -Arguments @\(\(Split-Path -Parent \$Dir\), ''/restore''.*\r?\n'   # C, F, P
  'no-aside-lock'   = '(?m)^[ \t]*Lock-Folder -Dir \$aside .*\r?\n'              # C, F, P
}
if ($Mutation) {
  if (-not $Mutations.ContainsKey($Mutation)) { throw "no mutation $Mutation; one of $($Mutations.Keys -join ', ')" }
  $text = [IO.File]::ReadAllText($InstallerPath)
  $cut = [regex]::Replace($text, $Mutations[$Mutation], '')
  if ($cut -eq $text) { throw "mutation $Mutation cut nothing from $InstallerPath" }
  $InstallerPath = Join-Path ([IO.Path]::GetTempPath()) ("install-$Mutation-" + [guid]::NewGuid().ToString('N') + '.ps1')
  [IO.File]::WriteAllText($InstallerPath, $cut)
}
if (-not $UpdaterPath) { $UpdaterPath = Join-Path $Kiosk 'kiosk-update-windows.ps1' }
# A device id and token in the shapes the installer makes them, and a server id
# in the shape a server's is.
$ValidId    = '3f2b8c1e-4d5a-4e6f-8a7b-9c0d1e2f3a4b'
# A repeated pair: random-looking hex here is what a secret scan reads as a key.
$ValidToken = 'ab' * 24
$ValidBound = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

# The rights that let an account change a file or folder, or what is in it:
# write data or add a file, append or add a folder, write extended attributes,
# delete a child, write attributes, delete, change permissions, take ownership,
# and the generic all and write bits an inherit-only ACE can carry.
$WriteMask = [int64]0x500D0156

function Test-That([bool]$Condition, [string]$Text) {
  if ($Condition) { return "ok:   $Text" }
  $Failures.Add($Text)
  return "FAIL: $Text"
}

# One case. One that throws is a failure, and the next case still runs, so a red
# run shows every check that fails rather than the first.
function Invoke-Case([string]$Name, [scriptblock]$Body) {
  if ($Cases.Count -gt 0 -and $Name.Substring(0, 1) -notin $Cases) { return }
  Write-Output "== $Name"
  try {
    & $Body
  } catch {
    $Failures.Add("$Name stopped: $($_.Exception.Message)")
    Write-Output "FAIL: $Name stopped: $($_.Exception.Message)"
  }
}

# Every ACE on $Path as 'Allow|Deny <sid> <rights>', sorted, inherited or not.
function Get-AceList([string]$Path) {
  $acl = Get-Acl -LiteralPath $Path
  return @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object {
    '{0} {1} {2}' -f $_.AccessControlType, $_.IdentityReference.Value, $_.FileSystemRights
  } | Sort-Object)
}

function Get-OwnerSid([string]$Path) {
  return (Get-Acl -LiteralPath $Path).GetOwner([Security.Principal.SecurityIdentifier]).Value
}

# The accounts other than SYSTEM, Administrators and TrustedInstaller that an
# Allow ACE lets change $Path. An inherit-only ACE does not apply to $Path itself
# (CREATOR OWNER on a Program Files folder is one).
function Get-Writer([string]$Path) {
  $acl = Get-Acl -LiteralPath $Path
  return @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object {
    $_.AccessControlType -eq 'Allow' -and
    $_.IdentityReference.Value -notin @($System, $Admins, $TrustedInstaller) -and
    -not ($_.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
    ([int64]$_.FileSystemRights -band $WriteMask)
  } | ForEach-Object { '{0} {1}' -f $_.IdentityReference.Value, $_.FileSystemRights } | Sort-Object)
}

function Invoke-AclCommand([string[]]$Arguments) {
  $out = & icacls.exe @Arguments 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { throw "icacls $($Arguments -join ' ') failed: $out" }
}

# The real installer, in its own process so its exit code is what a person sees.
function Invoke-Installer {
  $ErrorActionPreference = 'Continue'
  $out = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $InstallerPath 2>&1 | Out-String
  return [pscustomobject]@{ Exit = $LASTEXITCODE; Output = $out }
}

# Run the SYSTEM updater task once, as Task Scheduler does, and wait for it to end.
function Invoke-UpdaterTask {
  $name = 'StageUtilityKioskUpdate'
  $deadline = (Get-Date).AddMinutes(3)
  while ((Get-ScheduledTask -TaskName $name).State -eq 'Running' -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
  $before = (Get-ScheduledTaskInfo -TaskName $name).LastRunTime
  Start-ScheduledTask -TaskName $name
  do {
    Start-Sleep -Seconds 2
    $info = Get-ScheduledTaskInfo -TaskName $name
    $state = (Get-ScheduledTask -TaskName $name).State
  } while (($info.LastRunTime -le $before -or $state -eq 'Running') -and (Get-Date) -lt $deadline)
  return $info.LastTaskResult
}

# The standard account the hostile cases plant things as, with a random password
# made here and never written down.
function Add-HostileUser {
  $secret = New-Object Security.SecureString
  $random = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($random)
  foreach ($b in $random) { $secret.AppendChar([char](33 + ($b % 94))) }
  foreach ($c in 'aA1!'.ToCharArray()) { $secret.AppendChar($c) }
  New-LocalUser -Name $Hostile -Password $secret -AccountNeverExpires | Out-Null
}

# The state folders an installer moved aside.
function Get-AsideFolder {
  return @(Get-ChildItem -LiteralPath $env:ProgramData -Directory -Force -Filter 'StageUtility.old-*')
}

function Test-IsLink([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  return ($null -ne $item) -and [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint)
}

# Remove the links in $Dir (the links, never what they point to), at any depth.
function Clear-Link([string]$Dir) {
  foreach ($item in @(Get-ChildItem -LiteralPath $Dir -Force)) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      if ($item.PSIsContainer) { [IO.Directory]::Delete($item.FullName) } else { [IO.File]::Delete($item.FullName) }
    } elseif ($item.PSIsContainer) {
      Clear-Link $item.FullName
    }
  }
}

# Everything an install leaves, so each case starts from nothing.
function Clear-KioskInstall {
  foreach ($task in @('StageUtilityKiosk', 'StageUtilityKioskUpdate')) {
    if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $task -Confirm:$false }
  }
  foreach ($dir in @(@($StateDir, $AppDir, $LocalDir) + @(Get-AsideFolder | ForEach-Object { $_.FullName }))) {
    if (Test-IsLink $dir) {
      [IO.Directory]::Delete($dir)
    } elseif (Test-Path -LiteralPath $dir) {
      Invoke-AclCommand -Arguments @($dir, '/setowner', "*$Admins", '/C', '/Q')
      Invoke-AclCommand -Arguments @($dir, '/grant', "*${Admins}:(OI)(CI)F", '/C', '/Q')
      Clear-Link $dir
      Invoke-AclCommand -Arguments @($dir, '/setowner', "*$Admins", '/T', '/C', '/Q')
      Invoke-AclCommand -Arguments @($dir, '/grant', "*${Admins}:(OI)(CI)F", '/T', '/C', '/Q')
      Remove-Item -LiteralPath $dir -Recurse -Force
    }
  }
}

# Set $Path's DACL from SDDL with Win32's own parser, which takes a conditional
# (callback) ACE as written.
function Write-SddlDacl([string]$Path, [string]$Sddl) {
  if (-not ('KioskAclTest.Native' -as [type])) {
    Add-Type -Namespace KioskAclTest -Name Native -MemberDefinition @'
[DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
public static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr sd, out uint size);
[DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
public static extern bool SetFileSecurityW(string path, uint information, IntPtr sd);
[DllImport("kernel32.dll")]
public static extern IntPtr LocalFree(IntPtr memory);
'@
  }
  $sd = [IntPtr]::Zero
  $size = [uint32]0
  if (-not [KioskAclTest.Native]::ConvertStringSecurityDescriptorToSecurityDescriptorW($Sddl, 1, [ref]$sd, [ref]$size)) {
    throw "SDDL not understood: $Sddl (error $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))"
  }
  try {
    # DACL_SECURITY_INFORMATION and PROTECTED_DACL_SECURITY_INFORMATION.
    if (-not [KioskAclTest.Native]::SetFileSecurityW($Path, [uint32]2147483652, $sd)) {
      throw "could not set the DACL of $Path (error $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))"
    }
  } finally {
    [void][KioskAclTest.Native]::LocalFree($sd)
  }
}

# The DACL the installer leaves on the state folder, as SDDL, with $Extra added.
function Get-LockedSddl([string]$Extra) {
  return "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;$Me)$Extra"
}

# The account names in an ACL that are not SYSTEM, Administrators or TrustedInstaller.
function Get-OtherAccount([string]$Path) {
  $acl = Get-Acl -LiteralPath $Path
  return @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } |
    Where-Object { $_ -notin @($System, $Admins, $TrustedInstaller) } | Sort-Object -Unique)
}

# The folder a run moved aside that was not there before it.
function Get-NewAsideFolder([string[]]$Before) {
  return @(Get-AsideFolder | Where-Object { $_.FullName -notin $Before })
}

# A folder moved aside from an administrator's state folder: owned by
# Administrators, inheriting nothing, no ACE for anyone but SYSTEM and
# Administrators on it or on what is left in it, explicit or inherited, and no
# token, which lives in the state folder alone.
function Test-AsideLocked([string]$Dir, [string]$Label) {
  Test-That ((Get-OwnerSid $Dir) -eq $Admins) "${Label}: the folder moved aside is owned by Administrators ($(Get-OwnerSid $Dir))"
  Test-That ((Get-Acl -LiteralPath $Dir).AreAccessRulesProtected) "${Label}: the folder moved aside inherits nothing"
  foreach ($item in @(@(Get-Item -LiteralPath $Dir -Force) + @(Get-ChildItem -LiteralPath $Dir -Force))) {
    $others = (Get-OtherAccount $item.FullName) -join ', '
    Test-That (-not $others) "${Label}: $($item.FullName) has no ACE but SYSTEM's and Administrators' (also: [$others])"
  }
  Test-That (-not (Test-Path -LiteralPath (Join-Path $Dir 'token'))) "${Label}: no token is left in the folder moved aside"
}

function Read-Text([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return '' }
  return [IO.File]::ReadAllText($Path).Trim()
}

# The launcher's task fires every minute as this account; on a runner nobody needs
# it, and a launcher running beside these checks would only race them.
function Disable-KioskTask {
  if (Get-ScheduledTask -TaskName 'StageUtilityKiosk' -ErrorAction SilentlyContinue) {
    Disable-ScheduledTask -TaskName 'StageUtilityKiosk' | Out-Null
  }
}

# The launcher the stub serves, and the release's signature of it.
function Publish-Launcher([byte[]]$Bytes) {
  [IO.File]::WriteAllBytes((Join-Path $Served 'kiosk-windows.ps1'), $Bytes)
  $sig = $Rsa.SignData($Bytes, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
  [IO.File]::WriteAllBytes((Join-Path $Served 'kiosk-windows.ps1.sig'), $sig)
}

# The state folder's files must carry exactly the folder's three ACEs, and be owned
# by SYSTEM or Administrators.
$Locked = @("Allow $Admins FullControl", "Allow $Me ReadAndExecute, Synchronize", "Allow $System FullControl") | Sort-Object
function Test-Locked([string]$Path) {
  $got = (Get-AceList $Path) -join '; '
  $want = $Locked -join '; '
  Test-That ($got -eq $want) "${Path}: ACL is [$got], expected [$want]"
  $owner = Get-OwnerSid $Path
  Test-That ($owner -in @($System, $Admins)) "${Path}: owner is $owner, expected SYSTEM or Administrators"
}

function Test-AdminOnly([string]$Path) {
  $writers = (Get-Writer $Path) -join '; '
  Test-That (-not $writers) "${Path}: writable only by SYSTEM, Administrators and TrustedInstaller (also: [$writers])"
}

# -- The stub server -----------------------------------------------------------
New-Item -ItemType Directory -Path $Served | Out-Null
$Rsa = New-Object Security.Cryptography.RSACryptoServiceProvider 3072
[IO.File]::WriteAllText((Join-Path $Served 'release-signing.pub.xml'), $Rsa.ToXmlString($false))
Copy-Item -LiteralPath $UpdaterPath -Destination (Join-Path $Served 'kiosk-update-windows.ps1')
$Original = [IO.File]::ReadAllBytes((Join-Path $Kiosk 'kiosk-windows.ps1'))
Publish-Launcher $Original
# The two launchers the updater is offered in D and E, and where it puts them.
$first = [byte[]]($Original + [Text.Encoding]::ASCII.GetBytes("# acl test: first update`n"))
$second = [byte[]]($Original + [Text.Encoding]::ASCII.GetBytes("# acl test: second update`n"))
$launcher = Join-Path $StateDir 'kiosk.ps1'

$job = Start-Job -ScriptBlock {
  $Dir = $using:Served
  $ListenPort = $using:Port
  $names = @('kiosk-windows.ps1', 'kiosk-windows.ps1.sig', 'kiosk-update-windows.ps1', 'release-signing.pub.xml')
  $listener = New-Object Net.HttpListener
  $listener.Prefixes.Add("http://127.0.0.1:$ListenPort/")
  $listener.Start()
  while ($true) {
    $context = $listener.GetContext()
    $path = $context.Request.Url.AbsolutePath
    $res = $context.Response
    $body = $null
    if ($path -eq '/api/machine-updates/check') {
      # The server's answer: the launcher's digest, and update when the PC's differs.
      $bytes = [IO.File]::ReadAllBytes((Join-Path $Dir 'kiosk-windows.ps1'))
      $want = -join ([Security.Cryptography.SHA256]::Create().ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
      $have = [string]$context.Request.QueryString['have']
      $json = @{ update = ($have -ne $want); version = $want; reason = 'stub' } | ConvertTo-Json -Compress
      $body = [Text.Encoding]::UTF8.GetBytes($json)
      # Windows PowerShell hands a caller bytes, not text, without a text type.
      $res.ContentType = 'application/json; charset=utf-8'
    } elseif ($path.StartsWith('/kiosk/') -and $names -contains $path.Substring(7)) {
      $body = [IO.File]::ReadAllBytes((Join-Path $Dir $path.Substring(7)))
      $res.ContentType = 'application/octet-stream'
    }
    if ($null -eq $body) { $res.StatusCode = 404; $body = [byte[]]@() }
    $res.ContentLength64 = $body.Length
    $res.OutputStream.Write($body, 0, $body.Length)
    $res.Close()
  }
}
$env:STAGE_DOWNLOAD_FROM = "http://127.0.0.1:$Port"
$ready = $false
for ($i = 0; $i -lt 30 -and -not $ready; $i++) {
  try {
    [void](Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri "$env:STAGE_DOWNLOAD_FROM/kiosk/release-signing.pub.xml")
    $ready = $true
  } catch {
    Start-Sleep -Seconds 1
  }
}
if (-not $ready) {
  Receive-Job $job
  throw "the stub server did not answer on port $Port"
}

try {
  Clear-KioskInstall

  # -- A. A state folder another account created first ------------------------
  Invoke-Case 'A. a state folder created by a standard user, with a launcher and a token planted in it' {
    Add-HostileUser
    try {
      New-Item -ItemType Directory -Path $StateDir | Out-Null
      [IO.File]::WriteAllText((Join-Path $StateDir 'kiosk.ps1'), "Write-Output 'planted'`n")
      [IO.File]::WriteAllText((Join-Path $StateDir 'token'), $ValidToken)
      Invoke-AclCommand -Arguments @($StateDir, '/setowner', $Hostile, '/T', '/Q')
      Invoke-AclCommand -Arguments @($StateDir, '/grant', "${Hostile}:(OI)(CI)F", '/T', '/Q')
      $run = Invoke-Installer
      Disable-KioskTask
      Write-Output $run.Output
      Test-That ($run.Exit -eq 0) "the installer succeeds (exit $($run.Exit))"
      $aside = @(Get-AsideFolder)
      Test-That ($aside.Count -eq 1) "the old folder was moved aside ($($aside.Count) StageUtility.old-* folders)"
      if ($aside.Count -eq 1) {
        Test-That ((Get-OwnerSid $aside[0].FullName) -ne $Admins) 'the folder moved aside is left to the account that made it, which could read it all along'
      }
      if ($aside.Count -eq 1) {
        Test-That ((Read-Text (Join-Path $aside[0].FullName 'kiosk.ps1')) -eq "Write-Output 'planted'") 'what was planted is in the folder moved aside'
      }
      Test-That ((Read-Text $launcher) -ne "Write-Output 'planted'") 'the planted launcher is not the one installed'
      Test-That ((Read-Text (Join-Path $StateDir 'token')) -notin @('', $ValidToken)) 'the planted token is not kept: a new one is made'
      Test-Locked $StateDir
      foreach ($name in @('device-id', 'token', 'kiosk.ps1')) { Test-Locked (Join-Path $StateDir $name) }
    } finally {
      Clear-KioskInstall
      Remove-LocalUser -Name $Hostile
    }
  }

  # -- B. A first install --------------------------------------------------------
  Invoke-Case 'B. a first install' {
    $run = Invoke-Installer
    Write-Output $run.Output
    Disable-KioskTask
    Test-That ($run.Exit -eq 0) "the installer succeeds (exit $($run.Exit))"
    & icacls.exe $StateDir
    (Get-ScheduledTask -TaskName 'StageUtilityKiosk').Principal | Format-List UserId, LogonType, RunLevel | Out-String
    Test-Locked $StateDir
    foreach ($name in @('device-id', 'token', 'port', 'kiosk.ps1')) { Test-Locked (Join-Path $StateDir $name) }
    foreach ($path in @($AppDir, (Join-Path $AppDir 'kiosk-update.ps1'), (Join-Path $AppDir 'release-signing.pub.xml'), (Join-Path $AppDir 'update-from'))) {
      Test-AdminOnly $path
    }
    # Repeating for ever: an empty duration, not TimeSpan.MaxValue, which Task
    # Scheduler refuses.
    foreach ($task in @(@('StageUtilityKiosk', 'PT1M'), @('StageUtilityKioskUpdate', 'PT5M'))) {
      $repeats = @((Get-ScheduledTask -TaskName $task[0]).Triggers | Where-Object { $_.Repetition.Interval -eq $task[1] -and -not $_.Repetition.Duration })
      Test-That ($repeats.Count -eq 1) "$($task[0]) repeats every $($task[1]) with no end"
    }
    Test-That ((Get-AsideFolder).Count -eq 0) 'a first install moves nothing aside'
  }

  # -- C. A reinstall over an older installer's folder ------------------------
  Invoke-Case 'C. a reinstall over a folder an older installer left' {
    Clear-KioskInstall
    New-Item -ItemType Directory -Path $StateDir | Out-Null
    [IO.File]::WriteAllText((Join-Path $StateDir 'device-id'), $ValidId)
    [IO.File]::WriteAllText((Join-Path $StateDir 'token'), $ValidToken)
    [IO.File]::WriteAllText((Join-Path $StateDir 'bound-to'), $ValidBound)
    New-Item -ItemType Directory -Path (Join-Path $StateDir 'browser\Default') | Out-Null
    [IO.File]::WriteAllText((Join-Path $StateDir 'browser\Default\Preferences'), '{}')
    $run = Invoke-Installer
    Write-Output $run.Output
    Disable-KioskTask
    Test-That ($run.Exit -eq 0) "the reinstall succeeds (exit $($run.Exit))"
    Test-That ((Read-Text (Join-Path $StateDir 'device-id')) -eq $ValidId) 'the device id is kept'
    Test-That ((Read-Text (Join-Path $StateDir 'token')) -eq $ValidToken) 'the token is kept'
    $bound = Join-Path $LocalDir 'bound-to'
    Test-That ((Read-Text $bound) -eq $ValidBound) "bound-to moved to $bound"
    Test-That (-not (Test-Path -LiteralPath (Join-Path $StateDir 'bound-to'))) 'no bound-to is in the state folder'
    Test-That (-not (Test-Path -LiteralPath (Join-Path $StateDir 'browser'))) 'the old browser profile is not in the state folder'
    $aside = @(Get-AsideFolder)
    Test-That ($aside.Count -eq 1 -and (Test-Path -LiteralPath (Join-Path $aside[0].FullName 'browser\Default\Preferences'))) 'the old folder, browser profile and all, was moved aside'
    if ($aside.Count -eq 1) {
      Test-AsideLocked -Dir $aside[0].FullName -Label 'C'
      Test-That (Test-Path -LiteralPath (Join-Path $aside[0].FullName 'device-id')) 'C: the device id stays in the folder moved aside'
    }
    Test-Locked $StateDir
    foreach ($name in @('device-id', 'token', 'kiosk.ps1')) { Test-Locked (Join-Path $StateDir $name) }
  }

  # -- D. The updater replaces the launcher ----------------------------------------
  Invoke-Case 'D. the SYSTEM updater task replaces the launcher' {
    Publish-Launcher $first
    $result = Invoke-UpdaterTask
    $status = Get-Content -LiteralPath (Join-Path $AppDir 'status.json') -Raw | ConvertFrom-Json
    Write-Output "updater task result $result, status $($status | ConvertTo-Json -Compress)"
    Test-That ($status.state -eq 'updated') "the updater updated the launcher (state $($status.state): $($status.detail))"
    Test-That ([Convert]::ToBase64String([IO.File]::ReadAllBytes($launcher)) -eq [Convert]::ToBase64String($first)) 'kiosk.ps1 is the new launcher'
    Test-Locked $launcher
  }

  # -- E. The updater refuses a folder a standard user can write ---------------
  Invoke-Case 'E. the updater refuses a state folder a standard user can write' {
    Invoke-AclCommand -Arguments @($StateDir, '/grant', '*S-1-5-32-545:(OI)(CI)M', '/Q')
    Publish-Launcher $second
    $result = Invoke-UpdaterTask
    $status = Get-Content -LiteralPath (Join-Path $AppDir 'status.json') -Raw | ConvertFrom-Json
    Write-Output "updater task result $result, status $($status | ConvertTo-Json -Compress)"
    Test-That ($status.state -eq 'failed') "the updater refused (state $($status.state): $($status.detail))"
    Test-That ($status.detail -match 'writ') "the refusal says the folder can be written (detail: $($status.detail))"
    Test-That ([Convert]::ToBase64String([IO.File]::ReadAllBytes($launcher)) -eq [Convert]::ToBase64String($first)) 'kiosk.ps1 is unchanged'
  }

  # -- F. The installer locks the folder E left open ---------------------------
  Invoke-Case 'F. the installer, run again as the refusal says, moves the opened folder aside' {
    $before = @(Get-AsideFolder | ForEach-Object { $_.FullName })
    $run = Invoke-Installer
    Disable-KioskTask
    Test-That ($run.Exit -eq 0) "the reinstall succeeds (exit $($run.Exit))"
    $new = @(Get-NewAsideFolder $before)
    Test-That ($new.Count -eq 1) 'the opened folder was moved aside'
    # E's grant to Users is an explicit ACE: it must go too.
    if ($new.Count -eq 1) { Test-AsideLocked -Dir $new[0].FullName -Label 'F' }
    Test-That ((Read-Text (Join-Path $StateDir 'device-id')) -eq $ValidId) 'the device id is kept'
    Test-That ((Read-Text (Join-Path $StateDir 'token')) -eq $ValidToken) 'the token is kept'
    Test-Locked $StateDir
    Test-Locked $launcher
  }

  # -- I. A reinstall over a locked folder -------------------------------------
  Invoke-Case 'I. a reinstall over a folder that is still locked keeps it where it is' {
    $before = @(Get-AsideFolder).Count
    $run = Invoke-Installer
    Disable-KioskTask
    Test-That ($run.Exit -eq 0) "the reinstall succeeds (exit $($run.Exit))"
    Test-That (@(Get-AsideFolder).Count -eq $before) 'nothing was moved aside'
    Test-That ((Read-Text (Join-Path $StateDir 'token')) -eq $ValidToken) 'the token is kept'
    Test-Locked $StateDir
  }

  # -- G. The launcher on Windows PowerShell with no token -----------------------
  Invoke-Case 'G. the launcher, under Windows PowerShell, stops without a token' {
    Remove-Item -LiteralPath (Join-Path $StateDir 'token') -Force
    $log = Join-Path $LocalDir 'kiosk.log'
    if (Test-Path -LiteralPath $log) { Remove-Item -LiteralPath $log -Force }
    $ErrorActionPreference = 'Continue'
    $out = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $launcher 2>&1 | Out-String
    $exit = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    Write-Output $out
    Test-That ($exit -eq 1) "the launcher exits 1 (exit $exit)"
    $text = Read-Text $log
    Test-That ($text -match '\[kiosk\] no device id or token in ') "kiosk.log says why ($text)"
  }

  # -- H. What a standard user planted in an administrator's folder -------------
  Invoke-Case 'H. a server address and a token a standard user planted in a folder an administrator made' {
    Clear-KioskInstall
    Add-HostileUser
    try {
      New-Item -ItemType Directory -Path $StateDir | Out-Null
      [IO.File]::WriteAllText((Join-Path $StateDir 'device-id'), $ValidId)
      foreach ($planted in @(@('server', 'http://192.0.2.66:8788'), @('token', $ValidToken))) {
        $file = Join-Path $StateDir $planted[0]
        [IO.File]::WriteAllText($file, $planted[1])
        Invoke-AclCommand -Arguments @($file, '/setowner', $Hostile, '/Q')
      }
      $run = Invoke-Installer
      Disable-KioskTask
      Write-Output $run.Output
      Test-That ($run.Exit -eq 0) "the installer succeeds (exit $($run.Exit))"
      Test-That (-not (Test-Path -LiteralPath (Join-Path $StateDir 'server'))) 'the planted server address is not in the state folder'
      Test-That ((Read-Text (Join-Path $AppDir 'update-from')) -eq $env:STAGE_DOWNLOAD_FROM) "the updater asks the real server ($(Read-Text (Join-Path $AppDir 'update-from')))"
      Test-That ((Read-Text (Join-Path $StateDir 'token')) -notin @('', $ValidToken)) 'the token another account owned is not kept: a new one is made'
      Test-That ((Read-Text (Join-Path $StateDir 'device-id')) -eq $ValidId) 'the device id an administrator wrote is kept'
      Test-Locked $StateDir
    } finally {
      Clear-KioskInstall
      Remove-LocalUser -Name $Hostile
    }
  }

  # -- L. Links ------------------------------------------------------------------
  Invoke-Case 'L. links: a state folder that is a junction, and links inside one' {
    Clear-KioskInstall
    $outside = Join-Path ([IO.Path]::GetTempPath()) ('kiosk-acl-outside-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $outside | Out-Null
    try {
      # The state folder itself a junction to a folder elsewhere.
      & cmd.exe /c mklink /J "$StateDir" "$outside" | Out-Null
      $run = Invoke-Installer
      Disable-KioskTask
      Write-Output $run.Output
      Test-That ($run.Exit -ne 0) "the installer refuses a state folder that is a junction (exit $($run.Exit))"
      Test-That ($run.Output -match '\(a link\)') 'the refusal says it is a link'
      Test-That (@(Get-ChildItem -LiteralPath $outside -Force).Count -eq 0) 'nothing was written through the junction'
      Clear-KioskInstall

      # A junction and a symbolic link inside an administrator's folder.
      $secretDir = Join-Path $outside 'elsewhere'
      New-Item -ItemType Directory -Path $secretDir | Out-Null
      [IO.File]::WriteAllText((Join-Path $secretDir 'keep'), 'untouched')
      $secretToken = Join-Path $outside 'token-elsewhere'
      [IO.File]::WriteAllText($secretToken, $ValidToken)
      $ownerBefore = Get-OwnerSid $secretDir
      $aclBefore = (Get-AceList $secretDir) -join '; '
      New-Item -ItemType Directory -Path $StateDir | Out-Null
      [IO.File]::WriteAllText((Join-Path $StateDir 'device-id'), $ValidId)
      & cmd.exe /c mklink /J "$(Join-Path $StateDir 'browser')" "$secretDir" | Out-Null
      & cmd.exe /c mklink "$(Join-Path $StateDir 'token')" "$secretToken" | Out-Null
      Test-That ((Test-IsLink (Join-Path $StateDir 'browser')) -and (Test-IsLink (Join-Path $StateDir 'token'))) 'the links were made'
      $run = Invoke-Installer
      Disable-KioskTask
      Write-Output $run.Output
      Test-That ($run.Exit -eq 0) "the installer succeeds (exit $($run.Exit))"
      Test-That ((Read-Text (Join-Path $StateDir 'token')) -notin @('', $ValidToken)) 'the token is not read through a symbolic link: a new one is made'
      Test-That (-not (Test-IsLink (Join-Path $StateDir 'token'))) 'the token is a file, not the link'
      Test-That (-not (Test-Path -LiteralPath (Join-Path $StateDir 'browser'))) 'the junction is not in the state folder'
      Test-That ((Get-OwnerSid $secretDir) -eq $ownerBefore -and ((Get-AceList $secretDir) -join '; ') -eq $aclBefore) 'the junction target keeps its owner and ACL'
      Test-That ((Read-Text (Join-Path $secretDir 'keep')) -eq 'untouched') 'the junction target keeps what is in it'
      Test-Locked $StateDir
    } finally {
      Clear-KioskInstall
      Clear-Link $outside
      Remove-Item -LiteralPath $outside -Recurse -Force
    }
  }

  # -- N. The folder moved aside swapped for a junction --------------------------
  Invoke-Case 'N. an old folder swapped for a junction once it is moved aside is refused, and what it points to is untouched' {
    Clear-KioskInstall
    New-Item -ItemType Directory -Path $StateDir | Out-Null
    [IO.File]::WriteAllText((Join-Path $StateDir 'device-id'), $ValidId)
    [IO.File]::WriteAllText((Join-Path $StateDir 'token'), $ValidToken)
    # Elsewhere on the disk, with a token in it, and an owner and ACL of its own that
    # nothing the installer does to the junction may change.
    $outside = Join-Path ([IO.Path]::GetTempPath()) ('kiosk-acl-outside-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $outside | Out-Null
    [IO.File]::WriteAllText((Join-Path $outside 'token'), $ValidToken)
    $ownerBefore = Get-OwnerSid $outside
    $aclBefore = (Get-AceList $outside) -join '; '
    # The whole installer, with its move made the moment an attacker swaps the moved
    # folder for a link to that folder: a directory symbolic link, which icacls
    # follows unless told /L (it does not follow a junction either way).
    $lines = [IO.File]::ReadAllLines($InstallerPath)
    $upTo = [Array]::FindIndex($lines, [Predicate[string]] { param($l) $l.StartsWith('$isAdmin = ') })
    if ($upTo -lt 1) { throw "no `$isAdmin line in $InstallerPath to put the swap before" }
    $probe = Join-Path ([IO.Path]::GetTempPath()) ('kiosk-acl-swap-' + [guid]::NewGuid().ToString('N') + '.ps1')
    $swap = @'
function Move-StateDirAside([string]$From, [string]$To) {
  [IO.Directory]::Move($From, $To)
  [IO.Directory]::Move($To, "$To-real")
  & cmd.exe /c mklink /D "$To" "OUTSIDE" | Out-Null
}
'@
    $swap = $swap.Replace('OUTSIDE', $outside)
    [IO.File]::WriteAllText($probe, (($lines[0..($upTo - 1)] -join "`n") + "`n" + $swap + "`n" + ($lines[$upTo..($lines.Count - 1)] -join "`n") + "`n"))
    # A logon task for Close-KioskBrowser to disable, and the installer to enable again.
    Register-ScheduledTask -TaskName 'StageUtilityKiosk' -Action (New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0') `
      -Trigger (New-ScheduledTaskTrigger -AtLogOn) -Force | Out-Null
    try {
      $ErrorActionPreference = 'Continue'
      $out = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $probe 2>&1 | Out-String
      $code = $LASTEXITCODE
      $ErrorActionPreference = 'Stop'
      Write-Output $out
      Test-That ($code -ne 0 -and $out -match '\(a link\)') "the installer refuses to read from a folder moved aside that is now a link (exit $code)"
      Test-That ((Read-Text (Join-Path $StateDir 'token')) -ne $ValidToken) 'nothing was carried over through it'
      Test-That ((Get-OwnerSid $outside) -eq $ownerBefore) "what the junction points to keeps its owner ($(Get-OwnerSid $outside), was $ownerBefore)"
      Test-That (((Get-AceList $outside) -join '; ') -eq $aclBefore) 'what the junction points to keeps its ACL'
      Test-That (Test-Path -LiteralPath (Join-Path $outside 'token')) 'what the junction points to keeps what is in it'
      Test-That ((Get-ScheduledTask -TaskName 'StageUtilityKiosk').State -ne 'Disabled') 'the logon task is enabled again'
    } finally {
      Remove-Item -LiteralPath $probe -Force
      Clear-KioskInstall
      Remove-Item -LiteralPath $outside -Recurse -Force
    }
  }


  # -- P. Protected and admin-owned, but not locked ------------------------------
  Invoke-Case 'P. a protected, administrator-owned folder that another account can read, or with a conditional ACE, is moved aside' {
    foreach ($extra in @('(A;OICI;0x1200a9;;;BU)', '(XA;OICI;FA;;;WD;(Member_of {SID(WD)}))')) {
      Clear-KioskInstall
      New-Item -ItemType Directory -Path $StateDir | Out-Null
      [IO.File]::WriteAllText((Join-Path $StateDir 'device-id'), $ValidId)
      [IO.File]::WriteAllText((Join-Path $StateDir 'token'), $ValidToken)
      Invoke-AclCommand -Arguments @($StateDir, '/setowner', "*$Admins", '/Q')
      Write-SddlDacl -Path $StateDir -Sddl (Get-LockedSddl $extra)
      Write-Output ((Get-Acl -LiteralPath $StateDir).GetSecurityDescriptorSddlForm('Access'))
      $run = Invoke-Installer
      Disable-KioskTask
      Test-That ($run.Exit -eq 0) "${extra}: the installer succeeds (exit $($run.Exit))"
      $aside = @(Get-AsideFolder)
      Test-That ($aside.Count -eq 1) "${extra}: the folder was not taken as locked, and was moved aside"
      if ($aside.Count -eq 1) { Test-AsideLocked -Dir $aside[0].FullName -Label "P $extra" }
      Test-That ((Read-Text (Join-Path $StateDir 'token')) -eq $ValidToken) "${extra}: the token is kept"
      Test-That ((Get-Acl -LiteralPath $StateDir).GetSecurityDescriptorSddlForm('Access') -notmatch 'BU\)|\(XA;') "${extra}: the state folder no longer carries it"
    }
    Clear-KioskInstall
  }

  # -- K. The updater and a conditional ACE ---------------------------------------
  Invoke-Case 'K. the updater refuses a state folder with a conditional ACE' {
    Clear-KioskInstall
    Publish-Launcher $Original
    $run = Invoke-Installer
    Disable-KioskTask
    Test-That ($run.Exit -eq 0) "the installer succeeds (exit $($run.Exit))"
    Write-SddlDacl -Path $StateDir -Sddl (Get-LockedSddl '(XA;OICI;FA;;;WD;(Member_of {SID(WD)}))')
    Publish-Launcher $second
    $result = Invoke-UpdaterTask
    $status = Get-Content -LiteralPath (Join-Path $AppDir 'status.json') -Raw | ConvertFrom-Json
    Write-Output "updater task result $result, status $($status | ConvertTo-Json -Compress)"
    Test-That ($status.state -eq 'failed') "the updater refused (state $($status.state): $($status.detail))"
    Test-That ([Convert]::ToBase64String([IO.File]::ReadAllBytes($launcher)) -eq [Convert]::ToBase64String($Original)) 'kiosk.ps1 is unchanged'
    Clear-KioskInstall
  }

  # -- Q. A bound-to another account owns ------------------------------------------
  Invoke-Case 'Q. a bound-to another account owns is not carried over' {
    Clear-KioskInstall
    Add-HostileUser
    try {
      New-Item -ItemType Directory -Path $StateDir | Out-Null
      [IO.File]::WriteAllText((Join-Path $StateDir 'device-id'), $ValidId)
      $planted = Join-Path $StateDir 'bound-to'
      [IO.File]::WriteAllText($planted, $ValidBound)
      Invoke-AclCommand -Arguments @($planted, '/setowner', $Hostile, '/Q')
      $run = Invoke-Installer
      Disable-KioskTask
      Test-That ($run.Exit -eq 0) "the installer succeeds (exit $($run.Exit))"
      Test-That (-not (Test-Path -LiteralPath (Join-Path $LocalDir 'bound-to'))) "the planted bound-to is not in $LocalDir"
    } finally {
      Clear-KioskInstall
      Remove-LocalUser -Name $Hostile
    }
  }

  # -- R. A move that fails ----------------------------------------------------------
  Invoke-Case 'R. a move that fails enables the logon task again' {
    Clear-KioskInstall
    $run = Invoke-Installer
    Test-That ($run.Exit -eq 0) "a first install succeeds (exit $($run.Exit))"
    # Not locked any more, so the next install moves it aside; and a file in it held
    # open, as a running kiosk browser holds its profile, so the move fails.
    Invoke-AclCommand -Arguments @($StateDir, '/grant', '*S-1-5-32-545:(OI)(CI)RX', '/Q')
    Enable-ScheduledTask -TaskName 'StageUtilityKiosk' | Out-Null
    $held = [IO.File]::Open((Join-Path $StateDir 'device-id'), 'Open', 'Read', 'None')
    try {
      $run = Invoke-Installer
      Write-Output $run.Output
      Test-That ($run.Exit -ne 0) "the install stops (exit $($run.Exit))"
      Test-That ($run.Output -match 'could\s+not\s+move') 'it says it could not move the folder'
      Test-That ((Get-ScheduledTask -TaskName 'StageUtilityKiosk').State -ne 'Disabled') 'the logon task is enabled again'
      Test-That (Test-Path -LiteralPath $launcher) 'the old install is where it was'
    } finally {
      $held.Dispose()
      Clear-KioskInstall
    }
  }

  # -- S. A failure after the move ---------------------------------------------------
  Invoke-Case 'S. an install that stops after disabling the logon task enables it again' {
    Clear-KioskInstall
    $run = Invoke-Installer
    Test-That ($run.Exit -eq 0) "a first install succeeds (exit $($run.Exit))"
    # Not locked any more, so the next install disables the task and moves the
    # folder aside; and no server to download from, so it then stops.
    Invoke-AclCommand -Arguments @($StateDir, '/grant', '*S-1-5-32-545:(OI)(CI)RX', '/Q')
    Enable-ScheduledTask -TaskName 'StageUtilityKiosk' | Out-Null
    $from = $env:STAGE_DOWNLOAD_FROM
    $env:STAGE_DOWNLOAD_FROM = ''
    try {
      $run = Invoke-Installer
    } finally {
      $env:STAGE_DOWNLOAD_FROM = $from
    }
    Write-Output $run.Output
    Test-That ($run.Exit -ne 0 -and $run.Output -match 'which\s+server') "the install stops for want of a server (exit $($run.Exit))"
    Test-That ((Get-ScheduledTask -TaskName 'StageUtilityKiosk').State -ne 'Disabled') 'the logon task is enabled again'
    Clear-KioskInstall
  }

  # -- T. A token an administrator wrote, in a folder another account made ----------
  Invoke-Case 'T. a token in a folder another account made is replaced, whoever wrote it' {
    Clear-KioskInstall
    Add-HostileUser
    try {
      New-Item -ItemType Directory -Path $StateDir | Out-Null
      [IO.File]::WriteAllText((Join-Path $StateDir 'device-id'), $ValidId)
      [IO.File]::WriteAllText((Join-Path $StateDir 'token'), $ValidToken)
      # The folder is theirs; the token, as an older installer run over it would have
      # left it, an administrator's.
      Invoke-AclCommand -Arguments @($StateDir, '/setowner', $Hostile, '/Q')
      Invoke-AclCommand -Arguments @($StateDir, '/grant', "${Hostile}:(OI)(CI)F", '/T', '/Q')
      Invoke-AclCommand -Arguments @((Join-Path $StateDir 'token'), '/setowner', "*$Admins", '/Q')
      $run = Invoke-Installer
      Disable-KioskTask
      Write-Output $run.Output
      Test-That ($run.Exit -eq 0) "the installer succeeds (exit $($run.Exit))"
      Test-That ((Read-Text (Join-Path $StateDir 'token')) -notin @('', $ValidToken)) 'the token is not carried over: a new one is made'
      Test-That ($run.Output -match 'NEW\s+TOKEN' -and $run.Output -match 'Release') 'the run ends saying to release the screen and set it up again'
    } finally {
      Clear-KioskInstall
      Remove-LocalUser -Name $Hostile
    }
  }
} finally {
  Clear-KioskInstall
  Stop-Job $job
  Remove-Job $job
  Remove-Item -LiteralPath $Served -Recurse -Force
  $Rsa.Dispose()
}

Write-Output ''
if ($Failures.Count -gt 0) {
  Write-Output "$($Failures.Count) failed:"
  $Failures | ForEach-Object { Write-Output "  $_" }
  exit 1
}
Write-Output 'every check passed'
