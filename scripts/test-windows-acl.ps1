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
#   V. the updater refuses a state folder holding a file another account owns
#   U. the installer, run again as that refusal says, moves that folder aside
#   O. a state folder made the moment the old one is moved aside is refused, and
#      nothing is written into it
#   J. the launcher uses a server file Administrators own, and ignores one another
#      account owns, finding the server by discovery instead
#   W. the installer follows no redirect from the server
#   M. a standard user racing install after install (opening and creating files in
#      the state folder) plants nothing and reads no token, both ways round: in
#      first, the install refuses its folder; let in once the installer has made
#      the token, every create and every read it tries is refused
#
# -InstallerPath runs another installer. -Only runs the cases whose letters it
# names, and the cases they build on ($Needs: D works on the install C leaves, and
# so on). -Mutation cuts one guard out of the installer, the updater or the
# launcher (see $Mutations) and runs only the cases named for it: the run passes
# when every one of them FAILS, and fails, naming the case, when one passes, so a
# guard that stopped guarding, or a mutation that stopped matching, is seen.
#
# The release signing key is made here, in memory, for this run: only its public
# half is written, for the installer to fetch. Every failure is collected and
# printed, and the script exits 1 if there was any.
#
# Plain ASCII with no byte-order mark, and it runs under Windows PowerShell 5.1, as
# the installer does. See scripts/lint-powershell.ps1.
param([int]$Port = 18788, [string]$InstallerPath = '', [string]$UpdaterPath = '', [string]$LauncherPath = '', [string]$Mutation = '', [string[]]$Only = @())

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
if (-not $UpdaterPath) { $UpdaterPath = Join-Path $Kiosk 'kiosk-update-windows.ps1' }
if (-not $LauncherPath) { $LauncherPath = Join-Path $Kiosk 'kiosk-windows.ps1' }

# The cases each case works on what they leave: run with -Only, a case brings these
# with it. D updates the install C leaves, E opens the folder D's launcher is in, F
# locks what E opened, I reinstalls over what F locked, G runs the launcher C
# installed, and U reinstalls over the folder V found a planted file in.
$Needs = @{ 'D' = @('C'); 'E' = @('C', 'D'); 'F' = @('C', 'D', 'E'); 'I' = @('C', 'D', 'E', 'F'); 'G' = @('C'); 'U' = @('V') }

# The case letters to run for $Only: those, and every case they need, sorted.
function Expand-Case([string[]]$Only, [hashtable]$Needs) {
  $all = New-Object 'System.Collections.Generic.SortedSet[string]'
  foreach ($letter in $Only) {
    [void]$all.Add($letter)
    if ($Needs.ContainsKey($letter)) { foreach ($need in $Needs[$letter]) { [void]$all.Add($need) } }
  }
  return @($all)
}

# Each guard: the file it is in, the lines that are it, and the cases that fail when
# they are cut out.
$Mutations = @{
  'no-link-check'           = @('installer', '(?m)^[ \t]*Assert-NotLink \$\w+\r?\n', 'N')
  'no-owner-check'          = @('installer', '(?m)^.*-notin \$Owners\) \{ return .* \}\r?\n', 'Q')
  'no-task-enable'          = @('installer', '(?m)^[ \t]*Enable-KioskTask\r?\n', 'N', 'R', 'S')
  'no-link-flag'            = @('installer', "'/L', ", 'N')
  'no-setowner-link-flag'   = @('installer', '(?<=''/setowner'', "\*\$AdminsSid", )''/L'', ', 'N')
  'no-dacl-restore'         = @('installer', '(?m)^[ \t]*Invoke-AclCommand -Arguments @\(\(Split-Path -Parent \$Dir\), ''/restore''.*\r?\n', 'C', 'F', 'P')
  'no-aside-lock'           = @('installer', '(?m)^[ \t]*Lock-Folder -Dir \$aside .*\r?\n', 'C', 'F', 'P')
  'no-child-owner-check'    = @('installer', '(?m)^[ \t]*if \(\(Get-Acl -LiteralPath \$child\.FullName\)\.GetOwner.*\r?\n', 'U')
  'no-appeared-check'       = @('installer', '(?m)^[ \t]*if \(-not \$fresh -and \(-not \$existing -or \$aside\)\) \{\r?\n.*\r?\n[ \t]*\}\r?\n', 'O')
  'no-redirect-refusal'     = @('installer', ' -MaximumRedirection 0(?= -TimeoutSec)', 'W')
  'no-updater-child-owner'  = @('updater', '(?m)^[ \t]*if \(\$owner -notin @\(\$SystemSid, \$AdminsSid\)\) \{ return "\$\(\$child\.FullName\) is owned by \$owner" \}\r?\n', 'V')
  'no-state-lock'           = @('installer', '(?m)^[ \t]*Lock-Folder -Dir \$StateDir -Aces \$aces\r?\n', 'M')
  'no-server-owner-check'   = @('launcher', '(?m)^[ \t]*if \(\$owner -and \$owner -notin .*\r?\n', 'J')
}

# $Path with the mutation's lines cut out, written to a new file whose path is
# returned. A mutation that cuts nothing is an error: it would prove nothing.
function Copy-Mutated([string]$Path, [string]$Pattern, [string]$Name) {
  $text = [IO.File]::ReadAllText($Path)
  $cut = [regex]::Replace($text, $Pattern, '')
  if ($cut -eq $text) { throw "mutation $Name cut nothing from $Path" }
  $copy = Join-Path ([IO.Path]::GetTempPath()) ("$Name-" + [guid]::NewGuid().ToString('N') + '-' + (Split-Path -Leaf $Path))
  [IO.File]::WriteAllText($copy, $cut)
  return $copy
}

$MustFail = @()
if ($Mutation) {
  if (-not $Mutations.ContainsKey($Mutation)) { throw "no mutation $Mutation; one of $($Mutations.Keys -join ', ')" }
  $target, $pattern, $MustFail = $Mutations[$Mutation]
  $MustFail = @($MustFail)
  switch ($target) {
    'installer' { $InstallerPath = Copy-Mutated -Path $InstallerPath -Pattern $pattern -Name $Mutation }
    'updater'   { $UpdaterPath = Copy-Mutated -Path $UpdaterPath -Pattern $pattern -Name $Mutation }
    'launcher'  { $LauncherPath = Copy-Mutated -Path $LauncherPath -Pattern $pattern -Name $Mutation }
  }
  if ($Only.Count -eq 0) { $Only = $MustFail }
}
$Cases = @(Expand-Case $Only $Needs)
# The cases in which a check failed, or that stopped.
$FailedCases = New-Object 'System.Collections.Generic.SortedSet[string]'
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
  $letter = $Name.Substring(0, 1)
  if ($Cases.Count -gt 0 -and $letter -notin $Cases) { return }
  Write-Output "== $Name"
  $before = $Failures.Count
  try {
    & $Body
  } catch {
    $Failures.Add("$Name stopped: $($_.Exception.Message)")
    Write-Output "FAIL: $Name stopped: $($_.Exception.Message)"
  }
  if ($Failures.Count -gt $before) { [void]$FailedCases.Add($letter) }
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
# Its stderr lines arrive as error records; each is kept as its own text, since
# Out-String on a record puts "At ...", "CategoryInfo" and the like inside a
# message the child already wrapped, between any two of its words.
function Invoke-Installer {
  $ErrorActionPreference = 'Continue'
  $out = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $InstallerPath 2>&1 |
    ForEach-Object { if ($_ -is [Management.Automation.ErrorRecord]) { $_.Exception.Message } else { $_ } } | Out-String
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
# made here and never written down. Its credential is kept in memory, for the case
# that runs a process as it (M).
$HostileCredential = $null
function Add-HostileUser {
  $secret = New-Object Security.SecureString
  $random = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($random)
  foreach ($b in $random) { $secret.AppendChar([char](33 + ($b % 94))) }
  foreach ($c in 'aA1!'.ToCharArray()) { $secret.AppendChar($c) }
  New-LocalUser -Name $Hostile -Password $secret -AccountNeverExpires | Out-Null
  $script:HostileCredential = New-Object Management.Automation.PSCredential($Hostile, $secret)
}

# Grant $Account "Log on as a batch job", the logon a task with a stored password
# uses. A fresh standard account does not hold it (Users is not in the default
# list), and Task Scheduler does not add it when a task is registered from
# PowerShell, so the task is accepted and then never starts (result 0x41303). It
# is a logon right, not file access: the account stays a plain member of Users.
function Grant-BatchLogon([string]$Account) {
  if (-not ('KioskAclTest.Lsa' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace KioskAclTest {
  public static class Lsa {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct LsaString { public ushort Length; public ushort MaximumLength; public string Buffer; }
    [StructLayout(LayoutKind.Sequential)]
    struct ObjectAttributes { public int Length; public IntPtr RootDirectory; public IntPtr ObjectName; public uint Attributes; public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService; }
    [DllImport("advapi32.dll")]
    static extern uint LsaOpenPolicy(IntPtr system, ref ObjectAttributes attributes, uint access, out IntPtr policy);
    [DllImport("advapi32.dll")]
    static extern uint LsaAddAccountRights(IntPtr policy, byte[] sid, LsaString[] rights, uint count);
    [DllImport("advapi32.dll")]
    static extern uint LsaClose(IntPtr policy);
    [DllImport("advapi32.dll")]
    static extern uint LsaNtStatusToWinError(uint status);
    public static void AddRight(byte[] sid, string right) {
      ObjectAttributes attributes = new ObjectAttributes();
      IntPtr policy;
      // POLICY_CREATE_ACCOUNT | POLICY_LOOKUP_NAMES
      uint status = LsaOpenPolicy(IntPtr.Zero, ref attributes, 0x00000810, out policy);
      if (status != 0) { throw new System.ComponentModel.Win32Exception((int)LsaNtStatusToWinError(status)); }
      try {
        LsaString[] rights = new LsaString[1];
        rights[0].Buffer = right;
        rights[0].Length = (ushort)(right.Length * 2);
        rights[0].MaximumLength = (ushort)((right.Length + 1) * 2);
        status = LsaAddAccountRights(policy, sid, rights, 1);
        if (status != 0) { throw new System.ComponentModel.Win32Exception((int)LsaNtStatusToWinError(status)); }
      } finally {
        LsaClose(policy);
      }
    }
  }
}
'@
  }
  $sid = (New-Object Security.Principal.NTAccount($Account)).Translate([Security.Principal.SecurityIdentifier])
  $bytes = New-Object byte[] $sid.BinaryLength
  $sid.GetBinaryForm($bytes, 0)
  [KioskAclTest.Lsa]::AddRight($bytes, 'SeBatchLogonRight')
}

# What Task Scheduler says about $Task: its state, last run and principal, and its
# events. The operational channel is off on server images until a case turns it
# on. Never throws, so a task that did not start still says why.
function Get-TaskReport([string]$Task) {
  $lines = New-Object 'System.Collections.Generic.List[string]'
  try {
    $t = Get-ScheduledTask -TaskName $Task
    $info = Get-ScheduledTaskInfo -TaskName $Task
    $lines.Add("state $($t.State), last run $($info.LastRunTime), result $($info.LastTaskResult), principal $($t.Principal.UserId) $($t.Principal.LogonType) $($t.Principal.RunLevel)")
  } catch { $lines.Add("task: $($_.Exception.Message)") }
  try {
    $events = @(Get-WinEvent -LogName 'Microsoft-Windows-TaskScheduler/Operational' -MaxEvents 200 -ErrorAction Stop |
      Where-Object { $_.Message -like "*$Task*" } | Select-Object -First 15)
    foreach ($e in $events) { $lines.Add("event $($e.Id): $(($e.Message -replace '\s+', ' '))") }
    if ($events.Count -eq 0) { $lines.Add('no Task Scheduler events name it') }
  } catch { $lines.Add("events: $($_.Exception.Message)") }
  return ($lines -join "`n")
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

# Shares the file with a process still writing it (case M's racer appends to its log
# while this reads), and waits out the moment that process holds it alone.
function Read-Text([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return '' }
  for ($try = 1; ; $try++) {
    try {
      $stream = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
      try { return (New-Object IO.StreamReader($stream)).ReadToEnd().Trim() } finally { $stream.Dispose() }
    } catch [IO.IOException] {
      if ($try -ge 50) { throw }
      Start-Sleep -Milliseconds 100
    }
  }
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
$Original = [IO.File]::ReadAllBytes($LauncherPath)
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
    Add-Content -LiteralPath (Join-Path $Dir 'requests.log') -Value $path
    # With a `redirect` file here (case W), every download is moved to /moved/...,
    # which serves the same file: an installer that follows it gets the file.
    if ($path.StartsWith('/moved/')) { $path = $path.Substring(6) }
    elseif ($path.StartsWith('/kiosk/') -and (Test-Path -LiteralPath (Join-Path $Dir 'redirect'))) {
      $res.StatusCode = 302
      $res.RedirectLocation = "http://127.0.0.1:$ListenPort/moved$path"
      $res.ContentLength64 = 0
      $res.Close()
      continue
    }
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
      $tokenOwnerBefore = Get-OwnerSid $secretToken
      $tokenAclBefore = (Get-AceList $secretToken) -join '; '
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
      # What the symbolic link pointed to: neither written through, nor taken over.
      Test-That ((Read-Text $secretToken) -eq $ValidToken) 'the symbolic link target keeps what is in it'
      Test-That ((Get-OwnerSid $secretToken) -eq $tokenOwnerBefore) "the symbolic link target keeps its owner ($(Get-OwnerSid $secretToken), was $tokenOwnerBefore)"
      Test-That (((Get-AceList $secretToken) -join '; ') -eq $tokenAclBefore) 'the symbolic link target keeps its ACL'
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
    # Owned by this account, not Administrators: an elevated account's folder is
    # Administrators' already, so a /setowner Administrators that followed the link
    # would change nothing to see (-Mutation no-setowner-link-flag).
    Invoke-AclCommand -Arguments @($outside, '/setowner', "*$Me", '/Q')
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

  # -- V. The updater and a file another account owns -------------------------------
  Invoke-Case 'V. the updater refuses a state folder holding a file another account owns' {
    Clear-KioskInstall
    Publish-Launcher $Original
    $run = Invoke-Installer
    Disable-KioskTask
    Test-That ($run.Exit -eq 0) "the installer succeeds (exit $($run.Exit))"
    # The folder's own ACL as the installer left it; only the file is somebody
    # else's. It stays theirs once the account is gone: the owner is a SID.
    Add-HostileUser
    try {
      $planted = Join-Path $StateDir 'server'
      [IO.File]::WriteAllText($planted, 'http://192.0.2.66:8788')
      Invoke-AclCommand -Arguments @($planted, '/setowner', $Hostile, '/Q')
    } finally {
      Remove-LocalUser -Name $Hostile
    }
    Publish-Launcher $second
    $result = Invoke-UpdaterTask
    $status = Get-Content -LiteralPath (Join-Path $AppDir 'status.json') -Raw | ConvertFrom-Json
    Write-Output "updater task result $result, status $($status | ConvertTo-Json -Compress)"
    Test-That ($status.state -eq 'failed') "the updater refused (state $($status.state): $($status.detail))"
    Test-That ($status.detail -match 'server is owned by') "the refusal names the file and its owner (detail: $($status.detail))"
    Test-That ([Convert]::ToBase64String([IO.File]::ReadAllBytes($launcher)) -eq [Convert]::ToBase64String($Original)) 'kiosk.ps1 is unchanged'
  }

  # -- U. The installer, after V ---------------------------------------------------
  Invoke-Case 'U. the installer, run again as that refusal says, moves the folder with the planted file aside' {
    try {
      $before = @(Get-AsideFolder | ForEach-Object { $_.FullName })
      $token = Read-Text (Join-Path $StateDir 'token')
      $run = Invoke-Installer
      Disable-KioskTask
      Write-Output $run.Output
      Test-That ($run.Exit -eq 0) "the reinstall succeeds (exit $($run.Exit))"
      $new = @(Get-NewAsideFolder $before)
      Test-That ($new.Count -eq 1) 'the folder was not taken as locked, and was moved aside'
      Test-That (-not (Test-Path -LiteralPath (Join-Path $StateDir 'server'))) 'the planted server file is not in the state folder'
      Test-That ((Read-Text (Join-Path $StateDir 'token')) -eq $token) 'the token an administrator wrote is kept'
      Test-Locked $StateDir
      foreach ($item in @(Get-ChildItem -LiteralPath $StateDir -Force)) {
        $owner = Get-OwnerSid $item.FullName
        Test-That ($owner -in @($System, $Admins)) "$($item.FullName) is owned by SYSTEM or Administrators ($owner)"
      }
    } finally {
      Clear-KioskInstall
    }
  }

  # -- O. A folder made the moment the old one is moved aside -------------------------
  Invoke-Case 'O. a state folder made the moment the old one is moved aside is refused, and nothing is written into it' {
    Clear-KioskInstall
    # An older installer's folder, so this run moves it aside.
    New-Item -ItemType Directory -Path $StateDir | Out-Null
    [IO.File]::WriteAllText((Join-Path $StateDir 'device-id'), $ValidId)
    [IO.File]::WriteAllText((Join-Path $StateDir 'token'), $ValidToken)
    # The whole installer, with a new folder made at the old one's path the moment
    # it is moved, as another account could (any user may make a folder in
    # ProgramData), with a server address planted in it.
    $lines = [IO.File]::ReadAllLines($InstallerPath)
    $upTo = [Array]::FindIndex($lines, [Predicate[string]] { param($l) $l.StartsWith('$isAdmin = ') })
    if ($upTo -lt 1) { throw "no `$isAdmin line in $InstallerPath to put the swap before" }
    $probe = Join-Path ([IO.Path]::GetTempPath()) ('kiosk-acl-made-' + [guid]::NewGuid().ToString('N') + '.ps1')
    $swap = @'
function Move-StateDirAside([string]$From, [string]$To) {
  [IO.Directory]::Move($From, $To)
  New-Item -ItemType Directory -Path $From | Out-Null
  [IO.File]::WriteAllText((Join-Path $From 'server'), 'http://192.0.2.66:8788')
}
'@
    [IO.File]::WriteAllText($probe, (($lines[0..($upTo - 1)] -join "`n") + "`n" + $swap + "`n" + ($lines[$upTo..($lines.Count - 1)] -join "`n") + "`n"))
    Register-ScheduledTask -TaskName 'StageUtilityKiosk' -Action (New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0') `
      -Trigger (New-ScheduledTaskTrigger -AtLogOn) -Force | Out-Null
    try {
      $ErrorActionPreference = 'Continue'
      $out = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $probe 2>&1 | Out-String
      $code = $LASTEXITCODE
      $ErrorActionPreference = 'Stop'
      Write-Output $out
      Test-That ($code -ne 0 -and $out -match 'made\s+by\s+something\s+else') "the installer refuses a folder made while it ran (exit $code)"
      Test-That (-not (Test-Path -LiteralPath (Join-Path $StateDir 'token'))) 'no token was written into it'
      Test-That (-not (Test-Path -LiteralPath (Join-Path $StateDir 'kiosk.ps1'))) 'no launcher was written into it'
      Test-That ((Get-ScheduledTask -TaskName 'StageUtilityKiosk').State -ne 'Disabled') 'the logon task is enabled again'
    } finally {
      Remove-Item -LiteralPath $probe -Force
      Clear-KioskInstall
    }
  }

  # -- J. The launcher and the server file's owner -----------------------------------
  # The launcher runs as this account, as the logon task runs it, until it has
  # written its start page, which says which server it chose; then it is stopped,
  # and the browser it started, by process id.
  function Invoke-LauncherUntil([int]$Seconds) {
    foreach ($f in @('start.html', 'kiosk.log')) {
      $file = Join-Path $LocalDir $f
      if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
    }
    $process = Start-Process -FilePath 'powershell.exe' -PassThru -WindowStyle Hidden `
      -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "`"$launcher`"")
    $deadline = (Get-Date).AddSeconds($Seconds)
    while (-not (Test-Path -LiteralPath (Join-Path $LocalDir 'start.html')) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
    Start-Sleep -Seconds 1
    if (-not $process.HasExited) { Stop-Process -Id $process.Id -Force }
    $profileDir = Join-Path $LocalDir 'browser'
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe' OR Name = 'msedge.exe'")) {
      if ($p.CommandLine -and $p.CommandLine.Contains($profileDir)) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    }
    return [pscustomobject]@{ Start = Read-Text (Join-Path $LocalDir 'start.html'); Log = Read-Text (Join-Path $LocalDir 'kiosk.log') }
  }

  Invoke-Case 'J. the launcher uses a server file Administrators own, and ignores one another account owns' {
    Clear-KioskInstall
    Publish-Launcher $Original
    $run = Invoke-Installer
    Disable-KioskTask
    Test-That ($run.Exit -eq 0) "the installer succeeds (exit $($run.Exit))"
    Add-HostileUser
    try {
      $serverFile = Join-Path $StateDir 'server'
      [IO.File]::WriteAllText($serverFile, $env:STAGE_DOWNLOAD_FROM)
      Invoke-AclCommand -Arguments @($serverFile, '/setowner', "*$Admins", '/Q')
      $got = Invoke-LauncherUntil 60
      Test-That ($got.Start -match ('var server = "' + [regex]::Escape($env:STAGE_DOWNLOAD_FROM) + '"')) "Administrators' server file is used (start page: $($got.Start.Length) characters, log: $($got.Log))"
      Test-That ($got.Log -notmatch 'ignored') 'and nothing is ignored'

      Invoke-AclCommand -Arguments @($serverFile, '/setowner', $Hostile, '/Q')
      $got = Invoke-LauncherUntil 15
      Test-That ($got.Log -match 'ignored .*server, as it is owned by S-1-5-21-[0-9-]+, not SYSTEM or Administrators; finding the server by discovery instead') "the other account's server file is ignored, and says so (log: $($got.Log))"
      Test-That (-not $got.Start) 'no page is opened on the address it names (nothing answers discovery here)'
    } finally {
      Clear-KioskInstall
      Remove-LocalUser -Name $Hostile
    }
  }

  # -- W. A redirect from the server ---------------------------------------------------
  Invoke-Case 'W. the installer follows no redirect from the server' {
    Clear-KioskInstall
    Publish-Launcher $Original
    $flag = Join-Path $Served 'redirect'
    $requests = Join-Path $Served 'requests.log'
    [IO.File]::WriteAllText($flag, '')
    if (Test-Path -LiteralPath $requests) { Remove-Item -LiteralPath $requests -Force }
    try {
      $run = Invoke-Installer
      Disable-KioskTask
      Write-Output $run.Output
      Test-That ($run.Exit -ne 0) "the installer stops at a redirect (exit $($run.Exit))"
      Test-That (-not (Test-Path -LiteralPath $launcher)) 'no launcher was installed'
      $moved = @(Get-Content -LiteralPath $requests | Where-Object { $_ -like '/moved/*' })
      Test-That ($moved.Count -eq 0) "the address it was moved to was never asked ($($moved -join ', '))"
    } finally {
      Remove-Item -LiteralPath $flag -Force
      Clear-KioskInstall
    }
  }

  # -- M. A standard user racing installs -----------------------------------------------
  # A process running as a standard account loops on making the state folder,
  # creating files in it and opening its token. Left to chance it always gets there
  # first, so each outcome is forced, three times over:
  #
  #   a. let in before the installer starts, it has made the folder by the time the
  #      installer looks. The installer moves that aside, and the racing process has
  #      a few milliseconds to make it again, or put a file in the new one, before it
  #      is locked: the install refuses that, saying why. An attempt where it misses
  #      them ends with the installer's own folder, locked and wholly its own, which
  #      is no refusal to judge: it is a race lost, and is run again, up to five times
  #      in all. Five lost is a failure that says the race never came up.
  #   b. held back until the installer has made the token in its new folder (a
  #      watcher here lets it in), it races the rest of the install and goes on
  #      after: the install ends locked, and every create and every read of the
  #      token it tries is refused
  #   r. b again, as a reinstall over a folder that is not locked, which the
  #      installer moves aside: let in only once the token is in the new one
  #
  # The racing process notes each thing it did, and each refusal by its exception,
  # once per phase, and counts its rounds in a file the test reads whole. A phase it
  # never ran proves nothing, so b and r each require refusals and a count: ten rounds
  # between the token and the end of the install, and three more after the test has
  # seen it end, which the test waits for. The race is proved by what the racing
  # process attempted, and the test never asks how long it ran.
  Invoke-Case 'M. a standard user racing install after install plants nothing and reads no token' {
    Clear-KioskInstall
    Publish-Launcher $Original
    Add-HostileUser
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $Hostile
    $raceDir = Join-Path $env:SystemDrive ('kiosk-acl-race-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $raceDir | Out-Null
    Invoke-AclCommand -Arguments @($raceDir, '/grant', "${Hostile}:(OI)(CI)M", '/Q')
    $out = Join-Path $raceDir 'race.log'
    $stop = Join-Path $raceDir 'stop'
    # While pause is here the racing process waits, and says so with ack; it takes
    # the phase's name from phase as it starts again, and counts its rounds in rounds.
    $pause = Join-Path $raceDir 'pause'
    $ack = Join-Path $raceDir 'ack'
    $phase = Join-Path $raceDir 'phase'
    $rounds = Join-Path $raceDir 'rounds'
    $ready = Join-Path $raceDir 'ready'
    $racer = Join-Path $raceDir 'race.ps1'
    [IO.File]::WriteAllText($racer, @'
param([string]$StateDir, [string]$Out, [string]$Stop, [string]$Pause, [string]$Ack, [string]$Phase, [string]$Rounds)
$ErrorActionPreference = 'SilentlyContinue'
# The test reads this log while the loop writes it, and the test's read can hold the
# file for a moment. A line whose write loses that moment must be written again: with
# errors silenced a lost line is gone for good, and the test would read a racer that
# never noted it, or never stopped, as one that did not.
function Append([string]$Line) {
  for ($try = 1; $try -le 100; $try++) {
    try { [IO.File]::AppendAllText($Out, $Line + "`r`n"); return $true } catch { Start-Sleep -Milliseconds 50 }
  }
  return $false
}
[void](Append "started as $([Security.Principal.WindowsIdentity]::GetCurrent().Name)")
$label = ''
$seen = @{}
$round = 0
# Each thing once a phase: a line per attempt would slow the loop that must win a.
function Note([string]$Text) {
  if ($seen.ContainsKey($Text)) { return }
  if (Append "${label}: $Text") { $seen[$Text] = $true }
}
function Why($Err) {
  $e = $Err.Exception
  if ($e.InnerException) { $e = $e.InnerException }
  return $e.GetType().Name
}
$end = (Get-Date).AddMinutes(10)
while (-not (Test-Path -LiteralPath $Stop) -and (Get-Date) -lt $end) {
  if (Test-Path -LiteralPath $Pause) {
    if (-not (Test-Path -LiteralPath $Ack)) { [IO.File]::WriteAllText($Ack, '') }
    $label = ''
    Start-Sleep -Milliseconds 50
    continue
  }
  if (-not $label) { $label = [IO.File]::ReadAllText($Phase).Trim(); $seen = @{}; $round = 0; if ($label -like 'b*') { Start-Sleep -Seconds 8 } }  # TEMPORARY RED PROOF
  if (-not (Test-Path -LiteralPath $StateDir)) {
    try { [void][IO.Directory]::CreateDirectory($StateDir); Note 'made the state folder' } catch { Note "make the state folder: $(Why $_)" }
  }
  foreach ($name in @('server', 'planted', 'kiosk.ps1')) {
    try {
      $stream = [IO.File]::Open((Join-Path $StateDir $name), 'OpenOrCreate', 'ReadWrite', 'ReadWrite')
      $stream.Dispose()
      Note "opened $name to write"
    } catch { Note "open ${name}: $(Why $_)" }
  }
  try {
    [void][IO.File]::ReadAllText((Join-Path $StateDir 'token'))
    Note 'read the token'
  } catch { Note "token: $(Why $_)" }
  $round++
  if ($label -notlike 'r*') { try { [IO.File]::WriteAllText($Rounds, "$label $round") } catch { } }  # TEMPORARY RED PROOF
}
[void](Append 'stopped')
'@)
    # Lets the racing process in once the installer has written the token into a
    # state folder it made: a new one, and with $Asides folders moved aside by then.
    $watcher = {
      param([string]$StateDir, [string]$Pause, [string]$Ready, [int]$Asides)
      [IO.File]::WriteAllText($Ready, '')
      $deadline = (Get-Date).AddMinutes(2)
      while ((Get-Date) -lt $deadline) {
        $moved = @(Get-ChildItem -LiteralPath $env:ProgramData -Directory -Force -Filter 'StageUtility.old-*' -ErrorAction SilentlyContinue).Count
        if ($moved -ge $Asides -and (Test-Path -LiteralPath (Join-Path $StateDir 'token'))) {
          Remove-Item -LiteralPath $Pause -Force
          return 'let in'
        }
        Start-Sleep -Milliseconds 20
      }
      return 'never let in: no token appeared'
    }
    $task = 'StageUtilityAclRace'
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
      -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$racer`" -StateDir `"$StateDir`" -Out `"$out`" -Stop `"$stop`" -Pause `"$pause`" -Ack `"$ack`" -Phase `"$phase`" -Rounds `"$rounds`""
    # Hold the racing process, wait until it says it is held, and name its next phase.
    $hold = {
      param([string]$label)
      if (Test-Path -LiteralPath $ack) { Remove-Item -LiteralPath $ack -Force }
      [IO.File]::WriteAllText($pause, '')
      $deadline = (Get-Date).AddSeconds(30)
      while (-not (Test-Path -LiteralPath $ack) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 50 }
      if (-not (Test-Path -LiteralPath $ack)) { throw "the racing process did not stop for phase $label" }
      [IO.File]::WriteAllText($phase, $label)
    }
    # What the racing process noted in a phase.
    $noted = {
      param([string]$label)
      return @((Read-Text $out) -split "\r?\n" | Where-Object { $_.StartsWith("${label}: ") } | ForEach-Object { $_.Substring($label.Length + 2) })
    }
    # The racing process rewrites its counter in place, so a read can land between its
    # truncating the file and writing the number: empty or cut short is read again,
    # never taken as a count of nothing. A counter that names another phase, or does
    # not exist yet, is a real 0.
    $roundsIn = {
      param([string]$label)
      for ($try = 1; $try -le 50; $try++) {
        $text = Read-Text $rounds
        if ($text -match ('^' + [regex]::Escape($label) + ' (\d+)$')) { return [int]$Matches[1] }
        if ($text -match '^\S+ \d+$' -or -not (Test-Path -LiteralPath $rounds)) { return 0 }
        Start-Sleep -Milliseconds 20
      }
      throw "the racing process's round counter never read whole: '$text'"
    }
    # Whether the state folder is wholly the installer's, as it is when the racing
    # process got back in too late to matter: it and its token locked, it and
    # everything in it owned by SYSTEM or Administrators, nothing planted. Asserts
    # nothing; an in-first attempt that ends this way was a race lost, not judged.
    $installerOnly = {
      if (-not (Test-Path -LiteralPath $StateDir)) { return $false }
      if (Test-Path -LiteralPath (Join-Path $StateDir 'planted')) { return $false }
      foreach ($path in @($StateDir, (Join-Path $StateDir 'token'))) {
        if (-not (Test-Path -LiteralPath $path)) { return $false }
        if (((Get-AceList $path) -join '; ') -ne ($Locked -join '; ')) { return $false }
      }
      foreach ($path in @($StateDir) + @(Get-ChildItem -LiteralPath $StateDir -Force | ForEach-Object { $_.FullName })) {
        if ((Get-OwnerSid $path) -notin @($System, $Admins)) { return $false }
      }
      return $true
    }
    # b and r: the racing process held until the installer has made the token, then
    # racing the rest of the install and past it. What proves it a race is what the
    # racing process counted: $RaceRounds attempts between the token and the end of the
    # install, and three more once the test has seen the install end. Never how long
    # it ran. Its exit goes in $last, as what it writes is the checks' output.
    $last = @{ Exit = 0 }
    $RaceRounds = 10
    $installFirst = {
      param([string]$label, [int]$asides)
      if (Test-Path -LiteralPath $ready) { Remove-Item -LiteralPath $ready -Force }
      $watch = Start-Job -ScriptBlock $watcher -ArgumentList $StateDir, $pause, $ready, $asides
      try {
        $deadline = (Get-Date).AddSeconds(60)
        while (-not (Test-Path -LiteralPath $ready) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
        if (-not (Test-Path -LiteralPath $ready)) { throw "the watcher for phase $label did not start" }
        $run = Invoke-Installer
        # The racing process was let in when the token appeared, so what it has
        # counted since is its attempts while the installer was still running.
        $during = & $roundsIn $label
        Disable-KioskTask
        $how = if (Wait-Job -Job $watch -Timeout 5) { (Receive-Job -Job $watch) -join ' ' } else { 'never let in: still watching' }
      } finally {
        Remove-Job -Job $watch -Force
      }
      $last.Exit = $run.Exit
      # The racing process is told to stop only once the test has seen it attempt
      # three more rounds after the install ended, so that this holds however slowly
      # the runner lets it go round. It is waited for, not hoped for: only a racing
      # process that has stopped making attempts runs out the wait, and that is a
      # failure of the race, never of how long it took.
      $after = & $roundsIn $label
      $final = $after
      $deadline = (Get-Date).AddSeconds(30)
      while ($final -lt $after + 3 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100; $final = & $roundsIn $label }
      if ($run.Exit -ne 0) { Write-Output $run.Output }
      Test-That ($run.Exit -eq 0) "M ${label}: the install, with the racing process held back, ended (exit $($run.Exit))"
      Test-That ($how -eq 'let in') "M ${label}: the racing process was let in once the installer had made the token ($how)"
      if ($run.Exit -eq 0) {
        Test-Locked $StateDir
        Test-Locked (Join-Path $StateDir 'token')
        foreach ($item in @(Get-ChildItem -LiteralPath $StateDir -Force)) {
          $owner = Get-OwnerSid $item.FullName
          Test-That ($owner -in @($System, $Admins)) "M ${label}: $($item.FullName) is owned by SYSTEM or Administrators ($owner)"
        }
        Test-That (-not (Test-Path -LiteralPath (Join-Path $StateDir 'planted'))) "M ${label}: nothing was planted in the state folder"
      }
      $log = & $noted $label
      Write-Output "M ${label}: the racing process: $($log -join '; ')"
      Test-That ($during -ge $RaceRounds) "M ${label}: the race was real: the racing process attempted $RaceRounds rounds while the installer ran ($during)"
      Test-That ($final -ge $after + 3) "M ${label}: the race was real: the racing process went on for three rounds after the install ended ($after, then $final)"
      Test-That ($log -contains 'token: UnauthorizedAccessException') "M ${label}: the racing process tried the token and was refused"
      Test-That ($log -contains 'open planted: UnauthorizedAccessException') "M ${label}: the racing process tried to create a file in the state folder and was refused"
      $got = @($log | Where-Object { $_ -in @('made the state folder', 'read the token') -or $_ -like 'opened *' })
      Test-That ($got.Count -eq 0) "M ${label}: the racing process made, opened and read nothing in the state folder ($($got -join '; '))"
    }
    $started = $false
    try {
      & wevtutil.exe sl 'Microsoft-Windows-TaskScheduler/Operational' /e:true
      Grant-BatchLogon $Hostile
      # The installer's own tasks allow a start on batteries; this one does too, so
      # no power condition can hold it back.
      $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
      Register-ScheduledTask -TaskName $task -Action $action -Settings $settings -User $Hostile `
        -Password $HostileCredential.GetNetworkCredential().Password -Force | Out-Null
      # Held from the start: nothing has been cleared for it to race yet.
      [IO.File]::WriteAllText($pause, '')
      Start-ScheduledTask -TaskName $task
      $deadline = (Get-Date).AddSeconds(60)
      while (-not ((Read-Text $out) -match 'started') -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
      $started = (Read-Text $out) -match "started as .*\\$Hostile"
      if (-not $started) { Write-Output (Get-TaskReport $task) }
      Test-That $started "the racing process runs as $Hostile ($(Read-Text $out); task result $((Get-ScheduledTaskInfo -TaskName $task).LastTaskResult))"
      if ($started) {
        for ($i = 1; $i -le 3; $i++) {
          # a: in first. It makes the folder before the installer is started.
          $tries = 5
          $judged = $false
          for ($try = 1; $try -le $tries -and -not $judged; $try++) {
            $a = "a$i.$try"
            & $hold $a
            Clear-KioskInstall
            Remove-Item -LiteralPath $pause -Force
            $deadline = (Get-Date).AddSeconds(30)
            while ((& $noted $a) -notcontains 'made the state folder' -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
            $made = (& $noted $a) -contains 'made the state folder'
            Test-That $made "M ${a}: the racing process made the state folder before the install"
            if (-not $made) { $judged = $true; continue }
            $run = Invoke-Installer
            Disable-KioskTask
            Write-Output $run.Output
            if ($run.Exit -eq 0 -and (& $installerOnly)) {
              $next = if ($try -lt $tries) { 'retrying' } else { 'no tries left' }
              Write-Output "M ${a}: race lost, ${next}: the installer made and locked the state folder before the racing process got back in"
              continue
            }
            $judged = $true
            # Refused at whichever step the racing process reached first: the folder made
            # again after the move, made between the check and New-Item, or a file put
            # in the new one before it was locked. An install that ended with something
            # of the racing account's in its folder fails here too, as exit 0.
            Test-That ($run.Exit -ne 0 -and $run.Output -match 'made\s+by\s+something\s+else|something\s+was\s+created|already\s+exists') "M ${a}: the install refused the folder the racing process made, saying why (exit $($run.Exit))"
            Test-That (-not (Test-Path -LiteralPath (Join-Path $StateDir 'token'))) "M ${a}: no token was written into it"
          }
          if (-not $judged) { Test-That $false "M a${i}: the racer never got in first in $tries tries; the race did not come up, the installer was not judged" }

          # b: the installer first.
          & $hold "b$i"
          Clear-KioskInstall
          & $installFirst "b$i" 0
          if ($last.Exit -ne 0) { continue }

          # r: not locked (an ACE for LOCAL SERVICE), so it is moved aside and a new
          # one made; nothing in it the racing account could ever read.
          & $hold "r$i"
          Write-SddlDacl -Path $StateDir -Sddl (Get-LockedSddl '(A;OICI;0x1200a9;;;LS)')
          & $installFirst "r$i" (@(Get-AsideFolder).Count + 1)
        }
      }
    } finally {
      [IO.File]::WriteAllText($stop, '')
      $deadline = (Get-Date).AddSeconds(20)
      while ($started -and -not ((Read-Text $out) -match 'stopped') -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
      $taskState = if ($started) { "$((Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue).State); last result $((Get-ScheduledTaskInfo -TaskName $task -ErrorAction SilentlyContinue).LastTaskResult)" } else { 'never started' }
      if (Test-Path -LiteralPath $pause) { Remove-Item -LiteralPath $pause -Force }
      if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $task -Confirm:$false
      }
      $log = Read-Text $out
      # Only a racer that ran until told to stop proves anything by not reading it.
      Test-That ($started -and $log -match 'stopped') "M: the racing process ran until the installs were done (task $taskState; log ends: $((($log -split "\r?\n") | Select-Object -Last 3) -join ' | '))"
      Test-That ($log -notmatch 'read the token') 'M: the racing account never read the token'
      Clear-KioskInstall
      Remove-LocalUser -Name $Hostile
      Remove-Item -LiteralPath $raceDir -Recurse -Force -ErrorAction SilentlyContinue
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
  Write-Output "$($Failures.Count) failed, in cases $(@($FailedCases) -join ', '):"
  $Failures | ForEach-Object { Write-Output "  $_" }
}
# A mutation's run passes when every case named for it failed: the guard it cut
# out is what made them pass.
if ($Mutation) {
  $passed = @($MustFail | Where-Object { -not $FailedCases.Contains($_) })
  if ($passed.Count -gt 0) {
    Write-Output "mutation ${Mutation}: case $($passed -join ', ') passed with the guard cut out, so it does not guard it"
    exit 1
  }
  Write-Output "mutation ${Mutation}: case $($MustFail -join ', ') failed with the guard cut out, as it should"
  exit 0
}
if ($Failures.Count -gt 0) { exit 1 }
Write-Output 'every check passed'
